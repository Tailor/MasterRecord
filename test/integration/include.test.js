/**
 * include() and thenInclude() without asSplitQuery(), for every kind of relation and on every engine.
 *
 * Up to 1.54.0 a plain include() of a belongsTo, hasOne or hasMany relation threw "Cannot read properties of undefined"
 * on SQLite and MySQL, and on PostgreSQL the relation was not loaded. Every include() now runs one query per relation
 * after the main one, so a limit counts the rows asked for and no row comes back twice.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';
const { default: context } = await import('../../context.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-include-'));
after(async () => { await context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

class IncAuthor {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    IncPost(db) { db.hasMany('IncPost', 'author_id'); }          // named after its table
    Checked(db) { db.hasMany('IncPost', 'reviewer_id'); }        // named freely, and a second link to the same table
    profile(db) { db.hasOne('IncProfile', 'author_id'); }
}
class IncProfile {
    id(db) { db.integer().primary().auto(); }
    bio(db) { db.string(); }
    author(db) { db.belongsTo('IncAuthor', 'author_id'); }
}
class IncPost {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(); }
    IncAuthor(db) { db.belongsTo('IncAuthor', 'author_id').nullable(); }
    reviewer_id(db) { db.integer().nullable(); }                 // the key is a column of its own too
    reviewer(db) { db.belongsTo('IncAuthor', 'reviewer_id').nullable(); }
    comments(db) { db.hasMany('IncComment', 'post_id'); }
}
class IncComment {
    id(db) { db.integer().primary().auto(); }
    text(db) { db.string(); }
    post(db) { db.belongsTo('IncPost', 'post_id'); }
}
const MODELS = [IncAuthor, IncProfile, IncPost, IncComment];
const COLUMNS = {
    IncAuthor: 'name VARCHAR(50)', IncProfile: 'bio VARCHAR(50), author_id INTEGER',
    IncPost: 'title VARCHAR(50), author_id INTEGER, reviewer_id INTEGER', IncComment: 'text VARCHAR(50), post_id INTEGER',
};
const ROWS = [
    "INSERT INTO [IncAuthor] (name) VALUES ('ann'), ('bob'), ('cat')",
    "INSERT INTO [IncProfile] (bio, author_id) VALUES ('writes', 1), ('reads', 2)",
    "INSERT INTO [IncPost] (title, author_id, reviewer_id) VALUES ('p1', 1, 2), ('p2', 1, NULL), ('p3', 2, 1), ('p4', NULL, 1)",
    "INSERT INTO [IncComment] (text, post_id) VALUES ('c1', 1), ('c2', 1), ('c3', 3)",
];
const PK = { sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT', mysql: 'INT AUTO_INCREMENT PRIMARY KEY', postgres: 'SERIAL PRIMARY KEY' };

const ENGINES = [
    { name: 'sqlite', target: { type: 'better-sqlite3', connection: path.join(root, 'include.sqlite') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

for (const eng of ENGINES) {
    const Library = class extends context { constructor() { super(); this.env(eng.target); for (const m of MODELS) this.dbset(m); } };
    let made = null;
    async function make() {
        const ctx = new Library();
        await ctx._ensureReady();
        const run = (sql) => ctx.query(sql.replace(/\[(\w+)\]/g, eng.name === 'mysql' ? '`$1`' : '"$1"'));
        for (const m of MODELS) {
            await run(`DROP TABLE IF EXISTS [${m.name}]`);
            await run(`CREATE TABLE [${m.name}] (id ${PK[eng.name]}, ${COLUMNS[m.name]})`);
        }
        for (const sql of ROWS) await run(sql);
    }
    /** A test with a context of its own, and `sent()`: how many SELECTs since the last call. */
    const on = (title, fn) => test(`[${eng.name}] ${title}`, { skip: eng.target ? false : `set ${eng.envVar} to run`, timeout: 20000 }, async () => {
        await (made ||= make());
        const ctx = new Library();
        let selects = 0;
        ctx.on('command', (c) => { if (/^\s*SELECT/i.test(c.sql)) selects++; });
        await fn(ctx, () => { const n = selects; selects = 0; return n; });
    });
    const titles = (rows) => rows.map((r) => r.title).sort();
    /** What include() loaded: read without awaiting, so a relation that was left out does not load by itself here. */
    const loaded = (row, nav) => { assert.equal(row.__context.isNavigationLoaded(row, nav), true, `${nav} is loaded`); return row[nav]; };

    on('hasMany: every row gets its own rows, with one more query', async (ctx, sent) => {
        const authors = await ctx.IncAuthor.include((a) => a.IncPost).orderBy((a) => a.id).toList();
        assert.equal(sent(), 2);
        assert.deepEqual(authors.map((a) => [a.name, titles(loaded(a, 'IncPost'))]), [['ann', ['p1', 'p2']], ['bob', ['p3']], ['cat', []]]);
    });

    on('belongsTo: the parent, or null where there is none', async (ctx, sent) => {
        const posts = await ctx.IncPost.include('p => p.IncAuthor').orderBy((p) => p.id).toList();
        assert.equal(sent(), 2);
        assert.deepEqual(posts.map((p) => loaded(p, 'IncAuthor')?.name ?? null), ['ann', 'ann', 'bob', null]);
        assert.equal(posts[0].IncAuthor, posts[1].IncAuthor, 'one parent is one object');
    });

    on('hasOne, by its bare name', async (ctx) => {
        const authors = await ctx.IncAuthor.include('profile').orderBy((a) => a.id).toList();
        assert.deepEqual(authors.map((a) => loaded(a, 'profile')?.bio ?? null), ['writes', 'reads', null]);
    });

    on('a relation not named after its table, and a key that is a column too', async (ctx) => {
        const posts = await ctx.IncPost.include((p) => p.reviewer).orderBy((p) => p.id).toList();
        assert.deepEqual(posts.map((p) => [p.reviewer_id, loaded(p, 'reviewer')?.name ?? null]), [[2, 'bob'], [null, null], [1, 'ann'], [1, 'ann']]);
        const ann = await ctx.IncAuthor.include((a) => a.Checked).where((a) => a.name == $$, 'ann').single();
        assert.deepEqual(titles(loaded(ann, 'Checked')), ['p3', 'p4']);
    });

    on('several include() in one query, and thenInclude() two levels down', async (ctx, sent) => {
        const authors = await ctx.IncAuthor
            .include((a) => a.profile)
            .include((a) => a.IncPost).thenInclude((p) => p.comments)
            .orderBy((a) => a.id).toList();
        assert.equal(sent(), 4, 'authors, profiles, posts, comments');
        assert.equal(loaded(authors[0], 'profile').bio, 'writes');
        const p1 = loaded(authors[0], 'IncPost').find((p) => p.title === 'p1');
        assert.deepEqual(loaded(p1, 'comments').map((c) => c.text).sort(), ['c1', 'c2']);
        const [comment] = await ctx.IncComment.include((c) => c.post).thenInclude((p) => p.IncAuthor).orderByDescending((c) => c.id).take(1).toList();
        assert.equal(loaded(loaded(comment, 'post'), 'IncAuthor').name, 'bob');
    });

    on('where, order, take and skip count the rows of the query, not the related ones', async (ctx) => {
        const query = () => ctx.IncAuthor.where((a) => a.id < $$, 3).include((a) => a.IncPost);
        assert.deepEqual((await query().orderBy((a) => a.name).take(1).toList()).map((a) => [a.name, titles(loaded(a, 'IncPost'))]), [['ann', ['p1', 'p2']]]);
        assert.deepEqual((await query().orderBy((a) => a.name).skip(1).take(5).toList()).map((a) => [a.name, titles(loaded(a, 'IncPost'))]), [['bob', ['p3']]]);
        assert.deepEqual((await query().orderByDescending((a) => a.name).toList()).map((a) => a.name), ['bob', 'ann']);
        assert.equal(await query().count(), 2);
    });

    on('single(), first(), last() and findById()', async (ctx) => {
        const found = {
            single: await ctx.IncAuthor.where((a) => a.name == $$, 'ann').include((a) => a.IncPost).single(),
            first: await ctx.IncAuthor.include((a) => a.IncPost).first(),
            findById: await ctx.IncAuthor.include((a) => a.IncPost).findById(1),
        };
        for (const [how, ann] of Object.entries(found)) assert.deepEqual(titles(loaded(ann, 'IncPost')), ['p1', 'p2'], how);
        assert.equal(loaded(await ctx.IncPost.include((p) => p.IncAuthor).last(), 'IncAuthor'), null);
        assert.equal(await ctx.IncAuthor.where((a) => a.id == $$, 99).include((a) => a.IncPost).single(), null);
    });

    on('asSplitQuery() may stand anywhere and changes nothing', async (ctx, sent) => {
        for (const query of [ctx.IncAuthor.asSplitQuery().include((a) => a.IncPost), ctx.IncAuthor.include((a) => a.IncPost).asSplitQuery(), ctx.IncAuthor.include((a) => a.IncPost)]) {
            const rows = await query.orderBy((a) => a.id).toList();
            assert.deepEqual([sent(), titles(loaded(rows[0], 'IncPost'))], [2, ['p1', 'p2']]);
        }
    });

    on('a cached query without the relation does not answer one that includes it', async (ctx) => {
        await ctx.IncAuthor.cache().orderBy((a) => a.id).toList();
        const rows = await ctx.IncAuthor.cache().orderBy((a) => a.id).include((a) => a.IncPost).toList();
        assert.deepEqual(titles(loaded(rows[0], 'IncPost')), ['p1', 'p2']);
        await ctx.IncAuthor.cache().where((a) => a.id == $$, 2).single();
        assert.deepEqual(titles(loaded(await ctx.IncAuthor.cache().where((a) => a.id == $$, 2).include((a) => a.IncPost).single(), 'IncPost')), ['p3']);
    });

    on('asNoTracking() and asTracking() hold for the included rows', async (ctx) => {
        const [untracked] = await ctx.IncAuthor.asNoTracking().include((a) => a.IncPost).orderBy((a) => a.id).toList();
        loaded(untracked, 'IncPost')[0].title = 'changed';
        assert.equal(ctx.hasChanges(), false);
        ctx.setQueryTrackingBehavior('no-track');
        const [tracked] = await ctx.IncAuthor.asTracking().include((a) => a.IncPost).orderBy((a) => a.id).toList();
        loaded(tracked, 'IncPost')[0].title = 'changed';
        assert.equal(ctx.hasChanges(), true);
    });

    on('select() without the key is refused: the row would seem to have no related rows', async (ctx) => {
        await assert.rejects(ctx.IncAuthor.select((a) => a.name).include((a) => a.IncPost).toList(), /to include 'IncPost', the query must read IncAuthor\.id/);
        await assert.rejects(ctx.IncPost.select((p) => p.title).include((p) => p.IncAuthor).toList(), /to include 'IncAuthor', the query must read IncPost\.author_id/);
        const [post] = await ctx.IncPost.select((p) => p.author_id).include((p) => p.IncAuthor).toList();
        assert.equal(typeof loaded(post, 'IncAuthor').name, 'string');
    });

    on('what include() cannot do is refused, not ignored', async (ctx) => {
        assert.throws(() => ctx.IncAuthor.include((a) => a.IncPost.where((p) => p.id == 1)), /whole relation 'IncPost' and takes no condition/);
        assert.throws(() => ctx.IncAuthor.include('a => a.IncPost', 1), /takes no condition, column list or parameters/);
        assert.throws(() => ctx.IncAuthor.include('a => a.IncPost.comments'), /thenInclude\(\) loads the next level/);
        assert.throws(() => ctx.IncAuthor.include(), /include\(\) expects a relation/);
        assert.throws(() => ctx.IncAuthor.thenInclude('comments'), /must follow include\(\)/);
        await assert.rejects(ctx.IncAuthor.include('a => a.name').toList(), /'name' on IncAuthor is a column/);
        await assert.rejects(ctx.IncAuthor.include('a => a.nothing').toList(), /'nothing' is not a navigation of IncAuthor/);
        await assert.rejects(ctx.IncAuthor.include('a => a.IncPost').executeDelete(), /does not support include\(\)/);
        assert.throws(() => ctx.IncAuthor.include('a => a.IncPost').join(ctx.IncPost, 'a => a.id', 'p => p.reviewer_id'), /cannot be combined with join\(\)/);
        assert.equal((await ctx.IncAuthor.toList()).length, 3, 'and the next query is not affected');
    });
}

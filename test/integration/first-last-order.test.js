/**
 * first() and last() answer in the order the query asks for. Before 1.48 first() only knew orderBy(): after
 * orderByDescending() it sorted by primary key instead and returned the oldest row, and last() ignored every order.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: masterrecord } = await import('../../MasterRecord.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-first-last-'));
process.env.master = process.env.master || 'testing';

class FlNote {
    id(db) { db.integer().primary().auto(); }
    team(db) { db.integer(); }
    rank(db) { db.integer(); }
    body(db) { db.string(); }
}

const own = (target) => target && { ...target, database: `mr_first_last_${process.pid}` };
const ENGINES = [
    { name: 'sqlite', envVar: '', target: { type: 'sqlite', connection: path.join(root, 'first-last.sqlite3') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: own(mysqlTarget()) },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: own(postgresTarget()) },
];

after(async () => { await masterrecord.context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

for (const eng of ENGINES) {
    test(`${eng.name}: first() and last() keep the query's order`, { skip: eng.target ? false : `set ${eng.envVar} to run` }, async () => {
        class firstLastContext extends masterrecord.context { constructor() { super(); this.env(eng.target); this.dbset(FlNote); } }
        const ctx = new firstLastContext();
        await ctx.database.ensureCreated();
        try {
            // id:    1        2        3        4        5
            for (const [team, rank, body] of [[2, 10, 'c'], [1, 30, 'a'], [2, 30, 'b'], [1, 10, 'e'], [2, 20, 'd']]) await ctx.FlNote.insert({ team, rank, body });
            const id = async (query) => (await query)?.id;
            const notes = () => ctx.FlNote;

            // No order: by primary key.
            assert.equal(await id(notes().first()), 1);
            assert.equal(await id(notes().last()), 5);
            assert.equal(await id(notes().where('n => n.team == $$', 1).first()), 2);
            assert.equal(await id(notes().where('n => n.team == $$', 1).last()), 4);

            // One column, both ways.
            assert.equal(await id(notes().orderBy('n => n.body').first()), 2);
            assert.equal(await id(notes().orderBy('n => n.body').last()), 4);
            assert.equal(await id(notes().orderByDescending('n => n.body').first()), 4);
            assert.equal(await id(notes().orderByDescending('n => n.body').last()), 2);
            assert.equal(await id(notes().orderByDescending((n) => n.id).first()), 5);
            assert.equal(await id(notes().where('n => n.team == $$', 2).orderByDescending('n => n.id').first()), 5);
            assert.equal(await id(notes().asNoTracking().orderByDescending('n => n.id').first()), 5);

            // A second key, with its own direction.
            assert.equal(await id(notes().orderByDescending('n => n.rank').thenBy('n => n.body').first()), 2);
            assert.equal(await id(notes().orderByDescending('n => n.rank').thenByDescending('n => n.body').first()), 3);
            assert.equal(await id(notes().orderBy('n => n.rank').thenBy('n => n.body').last()), 3);
            assert.equal(await id(notes().orderBy('n => n.rank').thenByDescending('n => n.body').last()), 2);
            assert.equal(await id(notes().thenByDescending('n => n.body').first()), 4);
            assert.deepEqual((await notes().thenByDescending('n => n.body').toObjectList()).map((n) => n.id), [4, 5, 1, 3, 2]);

            // Several columns in one orderByDescending() all go down.
            assert.deepEqual((await notes().orderByDescending('n => [n.team, n.rank]').toObjectList()).map((n) => n.id), [3, 5, 1, 2, 4]);
            assert.equal(await id(notes().orderByDescending('n => [n.team, n.rank]').first()), 3);
            assert.equal(await id(notes().orderByDescending('n => [n.team, n.rank]').last()), 4);

            // pick() ends in first() too.
            assert.deepEqual(await notes().orderByDescending('n => n.id').pick('n => n.id', 'n => n.body').first(), { id: 5, body: 'd' });

            // Nothing matches, and the set is clean for the next query.
            assert.equal(await notes().where('n => n.team == $$', 9).orderByDescending('n => n.id').first(), null);
            assert.equal(await id(notes().first()), 1);
            await assert.rejects(() => notes().search({ in: ['body'], query: 'a' }).last(), /last\(\) after search\(\)/);
            assert.equal(await id(notes().last()), 5);
        } finally {
            await ctx.database.ensureDeleted();
        }
    });
}

test('sqlite: search().first() is the best match, not the lowest id', async () => {
    const target = { type: 'sqlite', connection: path.join(root, 'search.sqlite3') };
    class firstSearchContext extends masterrecord.context { constructor() { super(); this.env(target); this.dbset(FlNote); } }
    const ctx = new firstSearchContext();
    await ctx.database.ensureCreated();
    class Index extends masterrecord.schema {}
    const schema = new Index(firstSearchContext);
    await schema.createFullTextIndex({ tableName: 'FlNote', columns: ['body'] });
    await ctx.FlNote.insert({ team: 1, rank: 1, body: 'one apple among many other words in a long line of words about pears and plums' });
    await ctx.FlNote.insert({ team: 1, rank: 1, body: 'apple apple apple' });
    const best = (await ctx.FlNote.search({ in: ['body'], query: 'apple' }).toObjectList())[0];
    assert.equal(best.id, 2);
    assert.equal((await ctx.FlNote.search({ in: ['body'], query: 'apple' }).first()).id, 2);
});

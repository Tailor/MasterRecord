/**
 * search() on all three engines, against a real index: matching by the start of
 * a word, and the search as part of the query everywhere (count, exists,
 * aggregates, executeUpdate, executeDelete), not only in toList().
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js).
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: context } = await import('../../context.js');
const { default: SQLiteQuery } = await import('../../Migrations/migrationSQLiteQuery.js');
const { default: MySQLQuery } = await import('../../Migrations/migrationMySQLQuery.js');
const { default: PostgresQuery } = await import('../../Migrations/migrationPostgresQuery.js');

after(() => context.closeAll());

class SearchDoc {
    id(db) { db.integer().primary().auto(); }
    shelf(db) { db.integer(); }
    title(db) { db.string(); }
    body(db) { db.string().nullable(); }
    reads(db) { db.integer().default(0); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-search-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep }, ddl: SQLiteQuery },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget(), ddl: MySQLQuery },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget(), ddl: PostgresQuery },
];

const ROWS = [
    { shelf: 1, title: 'security-code-review', body: 'Reviews a change for security problems', reads: 1 },
    { shelf: 1, title: 'contract-check', body: 'Reads a contract against our own terms', reads: 2 },
    { shelf: 2, title: 'security-incident', body: 'What to do when something is on fire', reads: 4 },
    { shelf: 2, title: 'release-notes', body: 'Writes the notes and the review of a release', reads: 8 },
    { shelf: 2, title: 'Überblick', body: 'Not in English', reads: 16 },
];

async function fresh(eng) {
    const master = `search_${eng.name}`;
    const ctxName = `SearchCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(SearchDoc); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const run = (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.exec(s) : ctx.query(s, []));
    if (eng.name === 'sqlite') await run('DROP TABLE IF EXISTS SearchDoc_fts');
    await run(eng.name === 'mysql' ? 'DROP TABLE IF EXISTS `SearchDoc`' : 'DROP TABLE IF EXISTS "SearchDoc"');
    await run({
        sqlite: 'CREATE TABLE SearchDoc (id INTEGER PRIMARY KEY AUTOINCREMENT, shelf INTEGER, title TEXT, body TEXT, reads INTEGER DEFAULT 0)',
        mysql: 'CREATE TABLE `SearchDoc` (id INTEGER PRIMARY KEY AUTO_INCREMENT, shelf INTEGER, title VARCHAR(255), body TEXT, `reads` INTEGER DEFAULT 0) CHARACTER SET utf8mb4',
        postgres: 'CREATE TABLE "SearchDoc" (id SERIAL PRIMARY KEY, shelf INTEGER, title VARCHAR(255), body TEXT, reads INTEGER DEFAULT 0)',
    }[eng.name]);
    // 'simple': words are kept as written, which matching by their start needs.
    const stmts = new eng.ddl().createFullTextIndex({ tableName: 'SearchDoc', columns: ['title', 'body'], config: 'simple' });
    for (const s of Array.isArray(stmts) ? stmts : [stmts]) await run(s);
    for (const row of ROWS) {
        const doc = Object.assign(new SearchDoc(), row);
        ctx.SearchDoc.add(doc);
    }
    await ctx.saveChanges();
    return ctx;
}

const IN = ['title', 'body'];
const titles = (rows) => rows.map((r) => r.title).sort();

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`[${eng.name}] prefix: words are found by how they begin, every one of them`, { skip }, async () => {
        const ctx = await fresh(eng);
        const find = async (query) => titles(await ctx.SearchDoc.search({ in: IN, query, prefix: true }).toList());
        // As typed, letter by letter: a stemmed index loses the ones in the middle.
        for (const typed of ['sec', 'secu', 'secur', 'securi', 'securit', 'security', 'SECURITY']) {
            assert.deepEqual(await find(typed), ['security-code-review', 'security-incident'], typed);
        }
        assert.deepEqual(await find('sec rev'), ['security-code-review']);
        assert.deepEqual(await find('security-code'), ['security-code-review']);
        assert.deepEqual(await find('rev'), ['release-notes', 'security-code-review']);
        assert.deepEqual(await find('über'), ['Überblick']);
        assert.deepEqual(await find('sec nothing'), []);
    });

    test(`[${eng.name}] prefix: what somebody types is only words, never an operator or an error`, { skip }, async () => {
        const ctx = await fresh(eng);
        const find = async (query) => titles(await ctx.SearchDoc.search({ in: IN, query, prefix: true }).toList());
        for (const typed of ['!!!', '***', '&', "'", '"', '()', ' ']) assert.deepEqual(await find(typed), [], typed);
        for (const typed of ['sec & rev', 'sec* +rev', '"sec" (rev)', "sec' rev:*", 'sec | rev', '-sec -rev', 'sec\\ rev']) {
            assert.deepEqual(await find(typed), ['security-code-review'], typed);
        }
        assert.deepEqual(await find('sec OR contract'), []);
        assert.deepEqual(await find('sec NOT contract'), []);
    });

    test(`[${eng.name}] search with where() and and(), before and after it`, { skip }, async () => {
        const ctx = await fresh(eng);
        const s = { in: IN, query: 'security', config: 'simple' };
        for (const prefix of [false, true]) {
            const o = { ...s, prefix };
            assert.deepEqual(titles(await ctx.SearchDoc.search(o).where('d => d.shelf == $$', 2).toList()), ['security-incident']);
            assert.deepEqual(titles(await ctx.SearchDoc.where('d => d.shelf == $$', 2).search(o).toList()), ['security-incident']);
            assert.deepEqual(titles(await ctx.SearchDoc.where('d => d.shelf == $$', 2).and('d => d.reads == $$', 4).search(o).toList()), ['security-incident']);
            assert.deepEqual(titles(await ctx.SearchDoc.where('d => d.shelf == $$', 2).and('d => d.reads == $$', 5).search(o).toList()), []);
        }
        const page = await ctx.SearchDoc.search({ ...s, prefix: true }).orderBy('d => d.id').skip(1).take(1).toList();
        assert.deepEqual(titles(page), ['security-incident']);
        assert.equal(typeof Number(page[0].__rank), 'number');
    });

    test(`[${eng.name}] count, exists and aggregates count what was searched for`, { skip }, async () => {
        const ctx = await fresh(eng);
        for (const prefix of [false, true]) {
            const s = { in: IN, query: 'security', config: 'simple', prefix };
            assert.equal(await ctx.SearchDoc.search(s).count(), 2);
            assert.equal(await ctx.SearchDoc.where('d => d.shelf == $$', 2).search(s).count(), 1);
            assert.equal(await ctx.SearchDoc.search(s).where('d => d.shelf == $$', 2).and('d => d.reads == $$', 4).count(), 1);
            assert.equal(await ctx.SearchDoc.search(s).sum('reads'), 5);
            assert.equal(await ctx.SearchDoc.search(s).exists(), true);
            assert.equal(await ctx.SearchDoc.search({ ...s, query: 'nothing' }).exists(), false);
            const groups = await ctx.SearchDoc.search(s).groupBy('shelf').aggregate({ n: 'count' });
            assert.deepEqual(groups.map((g) => [Number(g.shelf), Number(g.n)]).sort(), [[1, 1], [2, 1]]);
        }
    });

    test(`[${eng.name}] executeUpdate and executeDelete touch only what was searched for`, { skip }, async () => {
        const ctx = await fresh(eng);
        const s = { in: IN, query: 'secur', prefix: true };
        assert.equal(await ctx.SearchDoc.search(s).where('d => d.shelf == $$', 2).executeUpdate({ reads: 100 }), 1);
        assert.equal(await ctx.SearchDoc.sum('reads'), 1 + 2 + 100 + 8 + 16);
        assert.equal(await ctx.SearchDoc.search(s).executeDelete(), 2);
        assert.deepEqual(titles(await ctx.SearchDoc.toList()), ['contract-check', 'release-notes', 'Überblick'].sort());
    });
}

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`[${eng.name}] a search with \`||\`, in a subquery and in a join`, { skip }, async () => {
        const ctx = await fresh(eng);
        const s = { in: IN, query: 'secur', prefix: true };
        // `||` stays inside its own brackets.
        assert.deepEqual(titles(await ctx.SearchDoc.where('d => d.shelf == $$ || d.reads == $$', 2, 2).search(s).toList()), ['security-incident']);
        assert.equal(await ctx.SearchDoc.where('d => d.shelf == $$ || d.reads == $$', 2, 2).search(s).count(), 1);
        const inner = ctx.SearchDoc.where('d => d.reads > $$', 0).search(s).select('d => d.id');
        assert.deepEqual(titles(await ctx.SearchDoc.where('d => d.shelf == $$ && d.id.any($$)', 2, inner).toList()), ['security-incident']);
        assert.equal((await ctx.SearchDoc.search(s).orderBy('d => d.id').first()).title, 'security-code-review');
        const picked = await ctx.SearchDoc.where('d => d.shelf == $$', 1).search(s).pick('d => d.title').toList();
        assert.deepEqual(picked.map((r) => r.title), ['security-code-review']);
        // A join: the search of either side, with the values of both in their places.
        const other = () => ctx.SearchDoc.where('o => o.reads > $$', 0).search({ ...s, query: 'incid' });
        const pairs = await ctx.SearchDoc.where('d => d.shelf == $$', 2).search({ ...s, query: 'notes' })
            .join(other(), 'd => d.shelf', 'o => o.shelf').pick('d => d.title', { other: 'o => o.title' }).toList();
        assert.deepEqual(pairs.map((r) => [r.title, r.other]), [['release-notes', 'security-incident']]);
        assert.equal(await ctx.SearchDoc.search(s).join(other(), 'd => d.shelf', 'o => o.shelf').count(), 1);
        assert.equal(await ctx.SearchDoc.join(ctx.SearchDoc.search(s), 'd => d.shelf', 'o => o.shelf').count(), 5);
    });
}

test('prefix and config are checked', async () => {
    const ctx = await fresh(ENGINES[0]);
    const search = (opts) => () => ctx.SearchDoc.search({ in: IN, query: 'a', ...opts });
    assert.throws(search({ prefix: 'yes' }), /`prefix` to be true or false/);
    assert.throws(search({ config: "simple'); DROP TABLE x; --" }), /name of a text-search configuration/);
});

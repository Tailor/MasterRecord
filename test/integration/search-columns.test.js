/**
 * search({ in }) looks in the columns it names, and in no other, on every
 * engine. Until 1.56.0 SQLite and PostgreSQL always looked in all columns of
 * the index.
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
const { default: Schema } = await import('../../Migrations/schema.js');
after(() => context.closeAll());

class SearchPage {
    id(db) { db.integer().primary(); }
    title(db) { db.string().nullable(); }
    name(db) { db.string().nullable(); }
    summary(db) { db.string().nullable(); }
    body(db) { db.text().nullable(); }
    notes(db) { db.text().nullable(); }
    secret(db) { db.text().nullable(); }   // never in the index
    reads(db) { db.integer(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-search-columns-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

const PAGES = [
    { id: 1, title: 'red apple', name: 'first', summary: 'fruit', body: 'about the sky', notes: 'zebra' },
    { id: 2, title: 'green pear', name: 'second', summary: 'fruit', body: 'a red apple pie', notes: null },
    { id: 3, title: 'apple apple', name: 'red', summary: null, body: 'nothing of it', notes: 'apple zebra' },
    { id: 4, title: 'pear', name: 'fourth', summary: 'apple', body: 'zebra pear', notes: 'red' },
    { id: 5, title: null, name: 'fifth', summary: 'sky', body: 'apple '.repeat(30), notes: 'green', secret: 'pear' },
].map((page) => ({ title: null, name: null, summary: null, body: null, notes: null, secret: null, reads: 1, ...page }));

const COLUMNS = ['title', 'name', 'summary', 'body', 'notes'];

/** An empty table and, unless `index` is null, its full-text index, made as a migration makes it. */
async function fresh(eng, index = { columns: COLUMNS, config: 'simple' }) {
    const master = `columns_${eng.name}`;
    const ctxName = `ColumnsCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(SearchPage); }
    } }[ctxName];
    const ctx = new Cls();
    await ctx._ensureReady();
    const run = async (sql) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.exec(sql) : ctx.query(sql, []));
    if (eng.name === 'sqlite') await run('DROP TABLE IF EXISTS SearchPage_fts');
    await run(`DROP TABLE IF EXISTS ${eng.name === 'mysql' ? '`SearchPage`' : '"SearchPage"'}`);
    await run(`CREATE TABLE ${eng.name === 'mysql' ? '`SearchPage`' : '"SearchPage"'} (id INTEGER PRIMARY KEY, title VARCHAR(255), name VARCHAR(255), summary VARCHAR(255), body TEXT, notes TEXT, secret TEXT, ${eng.name === 'mysql' ? '`reads`' : 'reads'} INTEGER)${eng.name === 'mysql' ? ' CHARACTER SET utf8mb4' : ''}`);
    const schema = new Schema(Cls);
    await schema._ensureReady();
    if (index) await schema.createFullTextIndex({ tableName: 'SearchPage', ...index });
    return { ctx, schema, run };
}

const seed = (ctx) => ctx.SearchPage.insert(PAGES);
const ids = (rows) => rows.map((row) => row.id).sort((a, b) => a - b);

// What each list of columns finds; `prefix` means the same on every engine: every word, somewhere in these columns.
const FINDS = [
    [['title'], 'apple', [1, 3]],
    [['body'], 'apple', [2, 5]],
    [['name'], 'red', [3]],
    [['summary'], 'app', [4]],
    [['notes'], 'zeb', [1, 3]],
    [['title'], 'red apple', [1]],
    [['title', 'name'], 'red apple', [1, 3]],          // one word in each
    [['name', 'body'], 'red apple', [2]],
    [['summary', 'notes'], 'app red', [4]],
    [['title', 'notes'], 'red zeb', [1]],              // the first and the fifth column
    [['title', 'notes'], 'apple zeb', [1, 3]],
    [['body', 'notes'], 'apple', [2, 3, 5]],
    [['name'], 'apple', []],
    [COLUMNS, 'apple', [1, 2, 3, 4, 5]],
    [COLUMNS, 'red apple', [1, 2, 3, 4]],
];

async function findsAll(ctx, label) {
    for (const [columns, query, want] of FINDS) {
        assert.deepEqual(ids(await ctx.SearchPage.search({ in: columns, query, prefix: true }).toList()), want, `${label}: ${query} in ${columns}`);
    }
}

for (const eng of ENGINES) {
    const skip = eng.envVar && !process.env[eng.envVar] ? `set ${eng.envVar}` : false;

    /** MySQL searches a list of columns only with an index on exactly these. The others have one index for all. */
    const alsoIndex = async (schema, lists) => {
        for (const columns of lists) {
            if (schema.context.isMySQL) await schema.createFullTextIndex({ tableName: 'SearchPage', columns, indexName: `idx_page_${columns.join('_')}` });
        }
    };

    test(`[${eng.name}] a search finds what is in the columns it names`, { skip }, async () => {
        const { ctx, schema } = await fresh(eng);
        await alsoIndex(schema, FINDS.map(([columns]) => columns).filter((c) => c !== COLUMNS).filter((c, i, all) => all.findIndex((o) => String(o) === String(c)) === i));
        await seed(ctx);
        await findsAll(ctx, eng.name);
        assert.deepEqual(ids(await ctx.SearchPage.search({ in: ['name', 'title'], query: 'red apple', prefix: true }).toList()), [1, 3], 'in any order');
        assert.deepEqual(ids(await ctx.SearchPage.search({ in: ['title', 'title'], query: 'apple', prefix: true }).toList()), [1, 3], 'named twice');
        // Words, without prefix, with the config of the index.
        assert.deepEqual(ids(await ctx.SearchPage.search({ in: ['title'], query: 'apple', config: 'simple' }).toList()), [1, 3]);
        assert.deepEqual(ids(await ctx.SearchPage.search({ in: ['body'], query: 'apple', config: 'simple' }).toList()), [2, 5]);
        assert.deepEqual(ids(await ctx.SearchPage.search({ in: ['title'], query: 'app', config: 'simple' }).toList()), []);
        // A row that changes is found by what it says now.
        const page = await ctx.SearchPage.where('p => p.id == $$', 4).single();
        page.title = 'apple tree';
        page.summary = 'pear';
        await ctx.saveChanges();
        assert.deepEqual(ids(await ctx.SearchPage.search({ in: ['title'], query: 'apple', prefix: true }).toList()), [1, 3, 4]);
        assert.deepEqual(ids(await ctx.SearchPage.search({ in: ['summary'], query: 'apple', prefix: true }).toList()), []);
    });

    test(`[${eng.name}] every ending keeps to the columns, asked once or again`, { skip }, async () => {
        const { ctx, schema } = await fresh(eng);
        await alsoIndex(schema, [['title'], ['title', 'body']]);
        await seed(ctx);
        const q = ctx.SearchPage.where('p => p.id < $$', 5).search({ in: ['title'], query: 'apple', prefix: true }).and('p => p.id > $$', 0);
        for (let i = 0; i < 2; i++) {
            assert.equal(await q.count(), 2);
            assert.equal(await q.exists(), true);
            assert.equal(await q.sum('reads'), 2);
            assert.deepEqual(ids(await q.toList()), [1, 3]);
            assert.deepEqual(ids(await q.toObjectList()), [1, 3]);
            assert.equal((await q.orderByDescending('p => p.id').first()).id, 3);
            assert.deepEqual((await q.pick('p => p.id').toList()).map((r) => r.id).sort(), [1, 3]);
            assert.deepEqual(await q.groupBy('p => p.reads').aggregate({ n: 'count' }), [{ reads: 1, n: 2 }]);
            assert.deepEqual(ids(await ctx.SearchPage.where('p => p.id.any($$)', q.select('p => p.id')).toList()), [1, 3]);
            assert.deepEqual(ids(await q.join(ctx.SearchPage, 'p => p.id', 'o => o.id').pick('p => p.id').toList()), [1, 3]);
            assert.equal(await ctx.SearchPage.join(q, 'o => o.id', 'p => p.id').count(), 2);
            assert.equal(await ctx.SearchPage.leftJoin(q, 'o => o.id', 'p => p.id').where('p => p.id == null').count(), 3);
        }
        assert.equal(await q.executeUpdate({ reads: 7 }), 2);
        assert.deepEqual(ids(await ctx.SearchPage.where('p => p.reads == $$', 7).toList()), [1, 3]);
        assert.equal(await q.executeDelete(), 2);
        assert.deepEqual(ids(await ctx.SearchPage.toList()), [2, 4, 5]);
        assert.equal(await q.executeDelete(), 0);
        assert.equal(await ctx.SearchPage.count(), 3);
    });

    test(`[${eng.name}] the rank counts the words of these columns`, { skip }, async () => {
        const { ctx, schema } = await fresh(eng);
        await alsoIndex(schema, [['title'], ['body']]);
        await seed(ctx);
        await ctx.SearchPage.where('p => p.id == $$', 1).executeUpdate({ body: 'apple '.repeat(40) });
        const rows = await ctx.SearchPage.search({ in: ['title'], query: 'apple', prefix: true }).toList();
        for (const row of rows) assert.equal(typeof row.__rank, 'number');
        // MySQL has an index for each list, and its score also depends on how many rows it has counted so far.
        if (eng.name === 'mysql') { assert.deepEqual(ids(rows), [1, 3]); return; }
        assert.deepEqual(rows.map((r) => r.id), [3, 1], 'twice in the title before once in the title and often in the body');
        const later = await ctx.SearchPage.search({ in: ['body', 'notes'], query: 'apple', prefix: true }).toList();   // the fourth column and the fifth
        assert.deepEqual([later.length, ids(later.slice(0, 2))], [4, [1, 5]]);
    });

    test(`[${eng.name}] a column that cannot be searched is refused in words that help`, { skip }, async () => {
        const { ctx } = await fresh(eng, { columns: ['title', 'body'], config: 'simple' });
        await seed(ctx);
        const find = (columns) => ctx.SearchPage.search({ in: columns, query: 'pear', prefix: true });
        assert.throws(() => find(['title', 'nothing']), /search\('nothing'\) — 'nothing' is not a column of SearchPage/);
        assert.throws(() => find(['title", "body']), /names of columns/);
        const words = {
            sqlite: /'secret' is not a column of the full-text index/,
            postgres: /names a column that is not in the full-text index\. The index has: title, body\./,
            mysql: /no FULLTEXT index on exactly the columns .* columns: \['title', 'secret'\]/,
        }[eng.name];
        await assert.rejects(find(['title', 'secret']).toList(), words);
        await assert.rejects(find(['title', 'secret']).count(), words);
        await assert.rejects(find(['title', 'secret']).executeDelete(), words);
        if (eng.name === 'mysql') await assert.rejects(find(['title']).toList(), /columns: \['title'\]/);
        assert.equal(await ctx.SearchPage.count(), 5);
        assert.deepEqual(ids(await find(['title', 'body']).toList()), [2, 4]);
    });
}

for (const eng of ENGINES) {
    const skip = eng.envVar && !process.env[eng.envVar] ? `set ${eng.envVar}` : false;

    test(`[${eng.name}] the migration of docs/FULL_TEXT_SEARCH.md`, { skip }, async () => {
        const { ctx, schema } = await fresh(eng, null);
        const up = async function () {
            await this.createFullTextIndex({ tableName: 'SearchPage', columns: ['title', 'name', 'body'] });
            if (this.context.isMySQL) {
                await this.createFullTextIndex({ tableName: 'SearchPage', columns: ['title', 'name'], indexName: 'idx_searchpage_fts_title_name' });
            }
        };
        const down = async function () {
            if (this.context.isMySQL) await this.dropFullTextIndex({ tableName: 'SearchPage', indexName: 'idx_searchpage_fts_title_name' });
            await this.dropFullTextIndex({ tableName: 'SearchPage' });
        };
        await up.call(schema);
        await down.call(schema);
        await up.call(schema);
        await seed(ctx);
        const find = async (columns) => ids(await ctx.SearchPage.search({ in: columns, query: 'apple', prefix: true, config: 'english' }).toList());
        assert.deepEqual(await find(['title', 'name']), [1, 3]);
        assert.deepEqual(await find(['title', 'name', 'body']), [1, 2, 3, 5]);
    });
}

// ---------------------------------------------------------------- SQLite

test('[sqlite] text in the words of FTS5 stays inside the columns', async () => {
    const { ctx } = await fresh(ENGINES[0]);
    await seed(ctx);
    const find = async (query, columns = ['title']) => ids(await ctx.SearchPage.search({ in: columns, query }).toList());
    assert.deepEqual(await find('apple OR pear'), [1, 2, 3, 4]);
    assert.deepEqual(await find('app*'), [1, 3]);
    assert.deepEqual(await find('"red apple"'), [1]);
    assert.deepEqual(await find('(red OR green) AND (apple OR pear)'), [1, 2]);
    assert.deepEqual(await find('apple NOT red'), [3]);
    assert.deepEqual(await find('body : apple', ['title', 'body']), [2, 5]);
    assert.deepEqual(await find('")" OR pear'), [2, 4], 'a parenthesis in quotes is text');
    await assert.rejects(find('red-apple'), /'apple' is not a column of the full-text index.*prefix: true/);
    // Written to close the filter and go on in every column.
    await assert.rejects(find('nothing) OR (apple'), /syntax error/);
    await assert.rejects(find('nothing) OR notes : (apple'), /syntax error/);
    await assert.rejects(find('apple)'), /syntax error/);
});

// ---------------------------------------------------------------- PostgreSQL

const pg = ENGINES[2];
const pgSkip = pg.target ? false : 'set MR_TEST_PG_URL';
const joined = (row) => COLUMNS.map((c) => `coalesce(${row}"${c}", '')`).join(" || ' ' || ");

/** The index as versions before 1.56.0 made it: one text of all columns, without labels. */
const oldIndex = (config) => [
    'ALTER TABLE "SearchPage" ADD COLUMN IF NOT EXISTS "__tsv" tsvector',
    `UPDATE "SearchPage" SET "__tsv" = to_tsvector('${config}', ${joined('')})`,
    'CREATE INDEX IF NOT EXISTS "idx_searchpage_fts" ON "SearchPage" USING GIN ("__tsv")',
    `CREATE OR REPLACE FUNCTION "searchpage_tsv_update"() RETURNS trigger AS $masterrecord$
BEGIN
    NEW."__tsv" := to_tsvector('${config}', ${joined('NEW.')});
    RETURN NEW;
END
$masterrecord$ LANGUAGE plpgsql`,
    'DROP TRIGGER IF EXISTS "searchpage_tsv_trigger" ON "SearchPage"',
    `CREATE TRIGGER "searchpage_tsv_trigger" BEFORE INSERT OR UPDATE ON "SearchPage"
                FOR EACH ROW EXECUTE FUNCTION "searchpage_tsv_update"()`,
];
const labelled = async (ctx) => (await ctx.query(`SELECT count(*)::int AS n FROM "SearchPage" WHERE "__tsv"::text ~ ':[0-9,A-C]*[ABC]'`))[0].n;

test('[postgres] an index of an older version finds the same, before and after rebuildFullTextIndex()', { skip: pgSkip }, async () => {
    const { ctx, schema, run } = await fresh(pg, null);
    for (const sql of oldIndex('simple')) await run(sql);
    await seed(ctx);
    assert.equal(await labelled(ctx), 0);
    await findsAll(ctx, 'old index');
    const all = async () => (await ctx.SearchPage.search({ in: COLUMNS, query: 'red apple', prefix: true }).toList()).map((r) => [r.id, r.__rank]);
    const before = await all();

    // The function is new, the rows are not: what a process sees while a migration is at work.
    const [, fn] = new (await import('../../Migrations/migrationPostgresQuery.js')).default().createFullTextIndex({ tableName: 'SearchPage', columns: COLUMNS, config: 'simple' });
    await run(fn);
    await findsAll(ctx, 'labels to come');
    await ctx.SearchPage.where('p => p.id == $$', 3).executeUpdate({ reads: 2 });
    assert.equal(await labelled(ctx), 1);
    await findsAll(ctx, 'one row with labels');

    for (const sql of oldIndex('simple')) await run(sql);
    await schema.rebuildFullTextIndex({ tableName: 'SearchPage', columns: COLUMNS });   // no config: the index keeps its own
    assert.equal(await labelled(ctx), 5);
    await findsAll(ctx, 'rebuilt');
    assert.deepEqual(await all(), before, 'a search in all columns has the same ranks as before');
    await ctx.SearchPage.insert({ ...PAGES[0], id: 6, title: 'apple six' });
    assert.deepEqual(ids(await ctx.SearchPage.search({ in: ['title'], query: 'six', prefix: true }).toList()), [6]);

    for (const sql of oldIndex('simple')) await run(sql);
    await schema.createFullTextIndex({ tableName: 'SearchPage', columns: COLUMNS, config: 'simple' });   // made again over the old one
    assert.equal(await labelled(ctx), 6);
});

test('[postgres] a stemming config, and an index somebody made by hand', { skip: pgSkip }, async () => {
    const { ctx, schema, run } = await fresh(pg, { columns: COLUMNS });   // 'english'
    await ctx.SearchPage.insert([
        { ...PAGES[0], id: 1, title: 'Running shoes', body: `Somebody's own text & more` },
        { ...PAGES[0], id: 2, title: 'Shoe', body: 'He runs' },
    ]);
    const find = async (query, columns) => ids(await ctx.SearchPage.search({ in: columns, query, config: 'english' }).toList());
    const finds = async () => {
        assert.deepEqual(await find('run', ['title']), [1]);
        assert.deepEqual(await find('runs', ['body']), [2]);
        assert.deepEqual(await find('run shoes', ['title', 'body']), [1, 2]);
        assert.deepEqual(await find('run shoes', ['title', 'notes']), [1]);
        assert.deepEqual(await find("somebody's & text", ['body']), [1]);
        assert.deepEqual(await find('the', ['body']), [], 'a stop word finds nothing');
        assert.deepEqual(await find("' & : | ! ( * \\", ['body']), []);
    };
    await finds();
    await schema.rebuildFullTextIndex({ tableName: 'SearchPage', columns: COLUMNS });
    await finds();
    await run('DROP TRIGGER "searchpage_tsv_trigger" ON "SearchPage"');   // nothing says how the words are labelled
    await finds();
});

test('[postgres] a search in some columns uses the index', { skip: pgSkip }, async () => {
    const { ctx } = await fresh(pg);
    await ctx.SearchPage.insert(Array.from({ length: 3000 }, (_, i) => ({ ...PAGES[0], id: i + 1, title: `title${i}`, body: `body${i} title${i + 1}` })));
    await ctx.query('ANALYZE "SearchPage"');
    for (const options of [{ prefix: true }, { config: 'simple' }]) {
        const [read] = await ctx.database.explain(async () => assert.deepEqual(ids(await ctx.SearchPage.search({ in: ['title'], query: 'title1234', ...options }).toList()), [1235]));
        assert.match(read.plan, /Bitmap Index Scan on idx_searchpage_fts/);
    }
});

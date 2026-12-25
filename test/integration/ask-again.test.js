/**
 * A query can be asked any number of times, and each time it asks the same:
 * no ending uses up its conditions, on any engine.
 *
 * Until 1.56.0 the first ending emptied the query, so a second one read every
 * row, and executeDelete() after a count() deleted every row.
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
after(() => context.closeAll());

class AskShelf {
    id(db) { db.integer().primary(); }
    name(db) { db.string(); }
}
class AskBook {
    id(db) { db.integer().primary(); }
    shelf_id(db) { db.integer(); }
    AskShelf(db) { db.belongsTo('AskShelf', 'shelf_id'); }
    title(db) { db.string(); }
    pages(db) { db.integer(); }
    tenant(db) { db.integer(); }
    note(db) { db.string().nullable(); }
    cover(db) { db.binary().nullable(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-ask-again-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

const SHELVES = [{ id: 1, name: 'near' }, { id: 2, name: 'far' }];
const BOOKS = [
    { id: 1, shelf_id: 1, title: 'ant', pages: 100, tenant: 1 },
    { id: 2, shelf_id: 1, title: 'bee', pages: 300, tenant: 1 },
    { id: 3, shelf_id: 1, title: 'cat', pages: 200, tenant: 1 },
    { id: 4, shelf_id: 1, title: 'dog', pages: 900, tenant: 1 },   // too long
    { id: 5, shelf_id: 2, title: 'elk', pages: 100, tenant: 1 },   // the other shelf
    { id: 6, shelf_id: 1, title: 'fox', pages: 250, tenant: 2 },   // another tenant's
].map((book) => ({ ...book, note: null, cover: Buffer.from(book.title) }));

function open(eng) {
    const master = `ask_${eng.name}`;
    const ctxName = `AskCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        tenant = 1;
        constructor() {
            super();
            this.env(envDir);
            this.dbset(AskShelf);
            this.dbset(AskBook).queryFilter('tenant', 'b => b.tenant == $$', (ctx) => ctx.tenant);
        }
    } }[ctxName];
    return new Cls();
}

const ids = (rows) => rows.map((row) => Number(row.id)).sort((a, b) => a - b);

// Every way to end a query that reads, and its answer for the books 1, 2 and 3.
const READS = {
    count: [(q) => q.count(), 3],
    'count of a column': [(q) => q.count('b => b.title'), 3],
    any: [(q) => q.any(), true],
    'any with a condition': [(q) => q.any('b => b.pages > $$', 250), true],
    exists: [(q) => q.exists(), true],
    first: [async (q) => (await q.first()).id, 1],
    last: [async (q) => (await q.last()).id, 3],
    single: [async (q) => (await q.single()).tenant, 1],
    find: [(q) => q.find(4), null],
    findById: [(q) => q.findById(4), null],
    toList: [async (q) => ids(await q.toList()), [1, 2, 3]],
    toObjectList: [async (q) => ids(await q.toObjectList()), [1, 2, 3]],
    pluck: [async (q) => (await q.pluck('title')).sort(), ['ant', 'bee', 'cat']],
    sum: [(q) => q.sum('pages'), 600],
    avg: [(q) => q.avg('pages'), 200],
    min: [(q) => q.min('pages'), 100],
    max: [(q) => q.max('pages'), 300],
    countDistinct: [(q) => q.countDistinct('pages'), 3],
    sumLength: [(q) => q.sumLength('title'), 9],
    byteSlice: [async (q) => (await q.orderByDescending('b => b.id').byteSlice('cover', { length: 2 })).bytes.toString(), 'ca'],
    pick: [async (q) => ids(await q.pick('b => b.id').toList()), [1, 2, 3]],
    select: [async (q) => ids(await q.asNoTracking().select('b => b.id').toList()), [1, 2, 3]],
    page: [async (q) => ids(await q.orderBy('b => b.pages').skip(1).take(1).toList()), [3]],
    groupBy: [(q) => q.groupBy('b => b.shelf_id').aggregate({ n: 'count' }), [{ shelf_id: 1, n: 3 }]],
    join: [async (q) => ids(await q.join(q.__context.AskShelf, 'b => b.shelf_id', 's => s.id').pick('b => b.id').toList()), [1, 2, 3]],
    subquery: [async (q) => (await q.__context.AskShelf.where('s => s.id.any($$)', q.select('b => b.shelf_id')).toList()).map((s) => s.name), ['near']],
    include: [async (q) => (await q.include('b => b.AskShelf').toList()).map((b) => b.AskShelf.name), ['near', 'near', 'near']],
    cache: [async (q) => ids(await q.cache().toList()), [1, 2, 3]],
    executeUpdate: [(q) => q.executeUpdate({ note: 'seen' }), 3],
};

for (const eng of ENGINES) {
    const skip = eng.envVar && !process.env[eng.envVar] ? `set ${eng.envVar}` : false;
    let c;
    const ready = async () => {
        if (!c) {
            c = open(eng);
            await c._ensureReady();
            const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
            const run = async (sql) => (eng.name === 'sqlite' ? c._SQLEngine.db.prepare(sql).run() : c.query(sql));
            for (const t of ['AskBook', 'AskShelf']) await run(`DROP TABLE IF EXISTS ${q(t)}`);
            await run(`CREATE TABLE ${q('AskShelf')} (id INTEGER PRIMARY KEY, name VARCHAR(255))`);
            await run(`CREATE TABLE ${q('AskBook')} (id INTEGER PRIMARY KEY, shelf_id INTEGER, title VARCHAR(255), pages INTEGER, tenant INTEGER, note VARCHAR(255) NULL, cover ${eng.name === 'postgres' ? 'BYTEA' : 'BLOB'} NULL)`);
            await c.AskShelf.insert(SHELVES);
        }
        c.tenant = 1;
        await c.AskBook.ignoreQueryFilters().executeDelete();
        await c.AskBook.insert(BOOKS);
        return c;
    };
    const left = async (x) => ids(await x.AskBook.ignoreQueryFilters().toObjectList());
    const wanted = (x) => x.AskBook.where('b => b.shelf_id == $$', 1).and('b => b.pages < $$', 500);   // 1, 2, 3

    test(`[${eng.name}] after any ending, every ending has the same answer`, { skip }, async () => {
        const x = await ready();
        for (const [first, [ask]] of Object.entries(READS)) {
            for (const [second, [askAgain, answer]] of Object.entries(READS)) {
                const q = wanted(x);
                await ask(q);
                assert.deepEqual(await askAgain(q), answer, `${second} after ${first}`);
            }
        }
    });

    test(`[${eng.name}] after any ending, executeDelete() deletes the rows written and no more`, { skip }, async () => {
        for (const [name, [ask]] of Object.entries(READS)) {
            const x = await ready();
            const q = wanted(x);
            await ask(q);
            assert.equal(await q.executeDelete(), 3, name);
            assert.deepEqual(await left(x), [4, 5, 6], name);
            assert.equal(await q.executeDelete(), 0, `${name}, deleted again`);
            assert.equal(await q.executeUpdate({ note: 'gone' }), 0, `${name}, updated after the delete`);
            assert.equal(await q.count(), 0, `${name}, counted after the delete`);
            assert.deepEqual(await left(x), [4, 5, 6], name);
        }
    });

    test(`[${eng.name}] a refused or failed ending leaves the query as it was`, { skip }, async () => {
        const x = await ready();
        const q = wanted(x);
        await assert.rejects(q.sum('nothing'), /not a column/);
        await assert.rejects(q.count('b => b.id == $$'), /expected 1 value/);
        await assert.rejects(q.executeUpdate({ nothing: 1 }), /not a column/);
        await assert.rejects(q.aggregate({ n: ['sum', 'nothing'] }), /not a column/);
        assert.throws(() => q.where('b => b.id == $$'), /expected 1 value/);
        assert.throws(() => q.thenInclude('s => s.id'), /must follow include/);
        assert.equal(await q.count(), 3);
        assert.equal(await q.executeDelete(), 3);
        assert.deepEqual(await left(x), [4, 5, 6]);
    });

    test(`[${eng.name}] asked at the same time`, { skip }, async () => {
        const x = await ready();
        const q = wanted(x);
        const [n, all, page, sum, last] = await Promise.all([q.count(), q.toList(), q.orderByDescending('b => b.id').take(2).toList(), q.sum('pages'), q.last()]);
        assert.deepEqual([n, ids(all), page.map((b) => b.id), sum, last.id], [3, [1, 2, 3], [3, 2], 600, 3]);
    });

    test(`[${eng.name}] queries made from one another do not share what is added later`, { skip }, async () => {
        const x = await ready();
        const near = x.AskBook.where('b => b.shelf_id == $$', 1);
        assert.equal(await near.count(), 4);
        const short = near.and('b => b.pages < $$', 250);
        assert.deepEqual(ids(await short.toList()), [1, 3]);
        const long = near.where('b => b.pages > $$ || b.title == $$', 800, 'bee');   // merged into the same where
        assert.deepEqual(ids(await long.toList()), [2, 4]);
        assert.deepEqual(ids(await near.toList()), [1, 2, 3, 4]);
        assert.deepEqual(ids(await short.toList()), [1, 3]);
        const page = near.orderBy('b => b.pages').thenByDescending('b => b.id').take(2);
        assert.deepEqual((await page.toList()).map((b) => b.id), [1, 3]);
        assert.deepEqual((await page.orderByDescending('b => b.pages').toList()).map((b) => b.id), [4, 2], 'a new order takes the place of the old one');
        assert.deepEqual((await page.skip(2).toList()).map((b) => b.id), [2, 4]);
        assert.equal(await near.executeDelete(), 4);
        assert.deepEqual(await left(x), [5, 6]);
    });

    test(`[${eng.name}] conditions bind their values in the order written`, { skip }, async () => {
        const x = await ready();
        const books = () => x.AskBook;
        const shelf = ['b => b.shelf_id == $$', 1], long = ['b => b.pages > $$', 250], dog = ['b => b.title == $$', 'dog'];
        assert.deepEqual(ids(await books().where(...shelf).and(...long).where(...dog).toList()), [4]);
        assert.deepEqual(ids(await books().and(...long).where(...shelf).toList()), [2, 4]);
        assert.deepEqual(ids(await books().and(...long).and(...shelf).toList()), [2, 4]);
        assert.deepEqual(ids(await books().where(...shelf).and(...long).where('b => b.title == $$ || b.pages == $$', 'bee', 100).toList()), [2]);
        assert.equal(await books().where(...shelf).and(...long).any(...dog), true);
        assert.equal((await books().where(...shelf).and(...long).findById(4)).title, 'dog');
        assert.equal(await books().where(...shelf).and(...long).where(...dog).executeDelete(), 1);
        assert.deepEqual(await left(x), [1, 2, 3, 5, 6]);
    });

    test(`[${eng.name}] several queries from one table kept in a variable`, { skip }, async () => {
        const x = await ready();
        const books = x.AskBook;
        assert.deepEqual(ids(await books.where('b => b.pages == $$', 100).toList()), [1, 5]);
        assert.deepEqual(ids(await books.where('b => b.shelf_id == $$', 2).toList()), [5]);
        assert.equal(await books.count(), 5);
        const both = await Promise.all([books.where('b => b.id == $$', 1).toList(), books.where('b => b.id == $$', 2).toList()]);
        assert.deepEqual(both.map(ids), [[1], [2]]);
        assert.equal((await books.find(3)).id, 3);
        const page = books.orderByDescending('b => b.id').take(1);   // the usual list: a page, and how many there are
        assert.equal(await books.count(), 5);
        assert.deepEqual(ids(await page.toList()), [5]);
        assert.deepEqual(ids(await books.where('b => b.shelf_id.any($$)', books.where('b => b.title == $$', 'elk').select('b => b.shelf_id')).toList()), [5]);
        assert.deepEqual(await books.where('b => b.id == $$', 1).join(books, 'b => b.pages', 'o => o.pages').where('o => o.id != $$', 1).pick({ id: 'o => o.id' }).toList(), [{ id: 5 }]);
        assert.deepEqual(await books.join(books.where('o => o.id == $$', 5), 'b => b.pages', 'o => o.pages').orderBy('b => b.id').pick('b => b.id').toList(), [{ id: 1 }, { id: 5 }]);
        assert.equal(await books.where('b => b.id == $$', 4).executeDelete(), 1);
        assert.equal(await books.where('b => b.id == $$', 5).executeDelete(), 1);
        assert.deepEqual(await left(x), [1, 2, 3, 6]);
    });

    test(`[${eng.name}] a clause counts although its result was thrown away`, { skip }, async () => {
        const x = await ready();
        const q = x.AskBook.where('b => b.shelf_id == $$', 1);
        q.and('b => b.pages < $$', 500);
        q.orderByDescending('b => b.id');
        assert.equal(await q.count(), 3);
        assert.deepEqual((await q.toList()).map((b) => b.id), [3, 2, 1]);
        q.and('b => b.id > $$', 1);
        assert.deepEqual((await q.toList()).map((b) => b.id), [3, 2]);
        assert.equal(await q.executeDelete(), 2);
        assert.deepEqual(await left(x), [1, 4, 5, 6]);

        const table = x.AskBook;
        table.asNoTracking();
        table.where('b => b.id == $$', 1);
        assert.equal(await table.count(), 1);
        assert.equal(await table.executeDelete(), 1);
        assert.deepEqual(await left(x), [4, 5, 6]);
    });

    test(`[${eng.name}] two queries that cannot be told apart are refused, not mixed`, { skip }, async () => {
        const x = await ready();
        const books = x.AskBook;
        const first = books.where('b => b.id == $$', 1);
        const second = books.where('b => b.id == $$', 2);
        await assert.rejects(first.toList(), /before you start the next one/);
        await assert.rejects(first.executeDelete(), /before you start the next one/);
        assert.throws(() => first.and('b => b.id == $$', 1), /before you start the next one/);
        assert.equal(await second.executeDelete(), 0, 'never more than was written');
        assert.deepEqual(await left(x), [1, 2, 3, 4, 5, 6]);
        // Started from the context they are two.
        assert.equal((await Promise.all([x.AskBook.where('b => b.id == $$', 1), x.AskBook.where('b => b.id == $$', 2)].map((q) => q.count()))).join(), '1,1');
    });

    test(`[${eng.name}] executeDelete() and executeUpdate() refuse a limit they would leave out`, { skip }, async () => {
        const x = await ready();
        const q = wanted(x);
        for (const limited of [() => q.take(1), () => q.orderBy('b => b.id').take(0), () => q.skip(1), () => q.orderBy('b => b.id').skip(1).take(1)]) {
            await assert.rejects(limited().executeDelete(), /executeDelete\(\) writes every row .* take\(\) or skip\(\)/);
            await assert.rejects(limited().executeUpdate({ note: 'x' }), /executeUpdate\(\) writes every row/);
        }
        await assert.rejects(q.groupBy('b => b.shelf_id').executeDelete(), /groupBy/);
        assert.equal(await x.AskBook.where('b => b.note == $$', 'x').count(), 0);
        assert.deepEqual(await left(x), [1, 2, 3, 4, 5, 6]);
        const keys = await q.orderBy('b => b.id').take(1).pluck('id');   // what the message says to do
        assert.equal(await x.AskBook.where('b => b.id.any($$)', keys).executeDelete(), 1);
        assert.deepEqual(await left(x), [2, 3, 4, 5, 6]);
    });

    test(`[${eng.name}] settings and query filters are the same each time`, { skip }, async () => {
        const x = await ready();
        const all = x.AskBook.ignoreQueryFilters();
        assert.equal(await all.count(), 6);
        assert.equal(await all.count(), 6, 'still without the filters');
        const mine = x.AskBook.where('b => b.shelf_id == $$', 1);
        assert.equal(await mine.count(), 4);
        x.tenant = 2;
        assert.deepEqual(ids(await mine.toList()), [6], 'a filter is read each time the query is asked');
        assert.equal(await mine.executeDelete(), 1);
        x.tenant = 1;
        assert.deepEqual(await left(x), [1, 2, 3, 4, 5]);

        const plain = x.AskBook.asNoTracking().where('b => b.id == $$', 1);
        for (let i = 0; i < 2; i++) assert.equal((await plain.single()).__noTracking, true);
        const books = x.AskBook;
        await books.asNoTracking().toList();
        const book = await books.where('b => b.id == $$', 2).single();   // tracked: the setting belonged to the other query
        book.note = 'kept';
        await x.saveChanges();
        assert.deepEqual(ids(await x.AskBook.where('b => b.note == $$', 'kept').toList()), [2]);
        await plain.toObjectList();
        assert.equal(await x.AskBook.where('b => b.id == $$', 1).toObjectList().then((r) => r.length), 1);
    });

    test(`[${eng.name}] a join is asked again, and so are the queries in it`, { skip }, async () => {
        const x = await ready();
        const books = x.AskBook.where('b => b.pages < $$', 500);
        const near = x.AskShelf.where('s => s.name == $$', 'near');
        const join = books.join(near, 'b => b.shelf_id', 's => s.id');
        const page = join.pick('b => b.id', { shelf: 's => s.name' }).orderBy('b => b.id').take(2);
        for (let i = 0; i < 2; i++) {
            assert.equal(await join.count(), 3);
            assert.deepEqual(await page.toList(), [{ id: 1, shelf: 'near' }, { id: 2, shelf: 'near' }]);
            assert.equal((await join.single()).title.length, 3);
            assert.equal((await join.toList()).length, 3, 'single() left no limit behind');
            assert.deepEqual(await page.where('b => b.id > $$', 1).toList(), [{ id: 2, shelf: 'near' }, { id: 3, shelf: 'near' }]);
            assert.equal(await page.count(), 3);
            assert.equal(await books.count(), 4);
            assert.equal(await near.count(), 1);
        }
        const steps = books.leftJoin(near, 'b => b.shelf_id', 's => s.id');
        steps.where('s => s.id == null');   // thrown away, and it counts
        steps.pick('b => b.id');
        assert.equal(await steps.count(), 1);
        assert.deepEqual(await steps.toList(), [{ id: 5 }]);
        assert.equal(await books.executeDelete(), 4);
        assert.deepEqual(await left(x), [4, 6]);
        assert.equal(await near.count(), 1);
    });

    test(`[${eng.name}] a subquery is used again, also to delete`, { skip }, async () => {
        const x = await ready();
        const near = x.AskShelf.where('s => s.name == $$', 'near').select('s => s.id');
        const there = x.AskBook.where('b => b.pages < $$ && b.shelf_id.any($$)', 500, near);
        assert.equal(await there.count(), 3);
        assert.deepEqual(ids(await there.toList()), [1, 2, 3]);
        assert.equal(await x.AskBook.where('b => !b.shelf_id.any($$)', near).count(), 1);
        assert.deepEqual(await near.toList().then(ids), [1]);
        assert.equal(await there.and('b => b.id < $$', 3).executeDelete(), 2);
        assert.equal(await there.executeDelete(), 1);
        assert.deepEqual(await left(x), [4, 5, 6]);
    });

    test(`[${eng.name}] asked again when the first time was before the connection`, { skip }, async () => {
        await ready();
        await context.closeAll();   // as in a new process: nothing connected yet
        const x = c = open(eng);
        if (eng.name === 'postgres') assert.ok(!x._SQLEngine, 'not connected yet');
        const near = x.AskShelf.where('s => s.name == $$ && s.id.any($$)', 'near', x.AskShelf.where('o => o.id < $$', 9).select('o => o.id')).select('s => s.id');
        const there = x.AskBook.where('b => b.pages < $$ && b.shelf_id.any($$) && b.id != $$', 500, near, 9);
        const join = there.join(x.AskShelf, 'b => b.shelf_id', 's => s.id');
        const answers = await Promise.all([there.count(), there.toList().then(ids), there.and('b => b.id > $$', 1).count(), join.count()]);
        assert.deepEqual(answers, [3, [1, 2, 3], 2, 3]);
        assert.deepEqual(ids(await there.toList()), [1, 2, 3]);
        assert.equal(await join.where('b => b.id > $$', 1).count(), 2);
        assert.equal(await x.AskBook.where('b => b.shelf_id.any($$)', near).count(), 4);
        assert.equal(await there.executeDelete(), 3);
        assert.deepEqual(await left(x), [4, 5, 6]);
    });
}

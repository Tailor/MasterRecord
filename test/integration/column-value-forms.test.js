/**
 * A value is stored and compared as its column holds it: a number in a column of
 * text is the text of the number, on all three engines.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

const AT = 1789000000000;

class CvShelf {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    memo(db) { db.text(); }
    seen(db) { db.time(); }
    made(db) { db.datetime(); }
    big(db) { db.bigint(); }
    n(db) { db.integer(); }
    f(db) { db.float(); }
    on(db) { db.boolean(); }
}

const ids = async (query) => (await query.orderBy((s) => s.id).toList()).map((s) => s.id);
const reload = (db, id) => new db.constructor().CvShelf.findById(id);

async function seeded(eng) {
    const { db } = await eng.open([CvShelf]);
    await db.CvShelf.insert([
        { name: '0', memo: 7, seen: AT, made: new Date(AT), big: AT, n: 1, f: 1, on: true },
        { name: 'bob', memo: 'x', seen: AT + 1000, made: new Date(AT + 1000), big: 5, n: 2, f: 2.5, on: false },
        { name: '007', memo: true, seen: AT + 2000, made: new Date(AT + 2000), big: null, n: 3, f: -1, on: null },
    ]);
    db.clearChangeTracker();
    return db;
}

for (const eng of engines('column-forms')) {
    test(`[${eng.name}] a number beside a column of text is compared as text`, eng.opts, async () => {
        const db = await seeded(eng);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.name == $$, 0)), [1]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.name == $$, 7)), [], "'007' is not '7'");
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.memo == $$, 7)), [1]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.name.any($$), [0, 'bob'])), [1, 2]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.name == 0)), [1]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.name.any(0, 'bob'))), [1, 2]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.seen == $$, AT)), [1]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.seen > $$, AT)), [2, 3]);
    });

    test(`[${eng.name}] the same condition answers a text after it was given a number`, eng.opts, async () => {
        const db = await seeded(eng);
        // MySQL keeps the types a prepared statement was first called with.
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.name == $$, 5)), []);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.name == $$, 'bob')), [2]);
    });

    test(`[${eng.name}] a number or a boolean is saved in a column of text as its text`, eng.opts, async () => {
        const db = await seeded(eng);
        const texts = async (id) => { const s = await reload(db, id); return [s.name, s.memo, s.seen]; };

        const added = db.CvShelf.new();
        added.name = 13; added.memo = 11; added.seen = 12;
        await db.saveChanges();
        assert.deepEqual(await texts(added.id), ['13', '11', '12'], 'add');

        added.name = 14; added.memo = true; added.seen = 15;
        await db.saveChanges();
        assert.deepEqual(await texts(added.id), ['14', 'true', '15'], 'change');

        await db.CvShelf.where((s) => s.id == $$, added.id).executeUpdate({ name: 16, memo: false, seen: 17 });
        assert.deepEqual(await texts(added.id), ['16', 'false', '17'], 'executeUpdate');

        await db.bulkUpdate('CvShelf', [{ id: 1, name: 18, memo: 19 }, { id: 2, name: 'r', memo: 'q' }]);
        assert.deepEqual((await texts(1)).slice(0, 2), ['18', '19'], 'bulkUpdate');
        assert.deepEqual((await texts(2)).slice(0, 2), ['r', 'q'], 'bulkUpdate');

        await db.CvShelf.upsert({ id: 1, name: 20, memo: true }, { on: ['id'] });
        assert.deepEqual((await texts(1)).slice(0, 2), ['20', 'true'], 'upsert');
    });

    test(`[${eng.name}] a Date beside a date column and beside a bigint`, eng.opts, async () => {
        const db = await seeded(eng);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.made == $$, new Date(AT + 1000))), [2]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.made > $$, new Date(AT))), [2, 3]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.big == $$, new Date(AT))), [1]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.big < $$, new Date(AT))), [2]);
    });

    test(`[${eng.name}] a boolean column takes 'true', '1' and 1; a number column takes true`, eng.opts, async () => {
        const db = await seeded(eng);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.on == $$, 'true')), [1]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.on == $$, 'false')), [2]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.on == $$, '1')), [1]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.on.any($$), ['true'])), [1]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.on.any(1))), [1]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.on.any(true, false))), [1, 2]);
        assert.deepEqual(await ids(db.CvShelf.where((s) => s.n == true)), [1]);

        const row = db.CvShelf.new();
        row.n = true; row.big = false; row.f = true;
        await db.saveChanges();
        const read = await reload(db, row.id);
        assert.deepEqual([read.n, Number(read.big), read.f], [1, 0, 1]);
    });

    test(`[${eng.name}] a key of text can be given as a number`, eng.opts, async () => {
        class CvTag { id(db) { db.string().primary(); } title(db) { db.string(); } }
        class CvPair { a(db) { db.string().primary(); } b(db) { db.string().primary(); } title(db) { db.string(); } }
        const { db } = await eng.open([CvTag, CvPair]);

        const tag = db.CvTag.new();
        tag.id = 5; tag.title = 'one';
        await db.saveChanges();
        tag.title = 'two';
        await db.saveChanges();
        assert.equal((await new db.constructor().CvTag.findById(5)).title, 'two');
        db.remove(tag);
        await db.saveChanges();
        assert.equal(await db.CvTag.count(), 0);

        await db.CvTag.insert([{ id: 7, title: 'x' }, { id: 8, title: 'y' }, { id: 'z', title: 'z' }]);
        await db.bulkDelete('CvTag', [7, 8]);
        assert.deepEqual(await db.CvTag.pluck('id'), ['z']);

        const pair = db.CvPair.new();
        pair.a = 1; pair.b = 2; pair.title = 'one';
        await db.saveChanges();
        pair.title = 'two';
        await db.saveChanges();
        assert.equal((await new db.constructor().CvPair.findById(1, 2)).title, 'two');
        db.remove(pair);
        await db.saveChanges();
        assert.equal(await db.CvPair.count(), 0);
    });
}

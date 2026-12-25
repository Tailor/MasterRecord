/**
 * 1.62.0: what a query can say about a row without SQL. A lambda works out a value (`a ?? b`, `.length`, sums), it
 * can name the tables of a join, and that is used to filter, sort, join, add up and write. whereExists(), takePer(),
 * grouped joins, limits and choices in executeUpdate(), and { returning }.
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-row-values-'));
process.env.master = process.env.master || 'testing';
after(async () => { await masterrecord.context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

class RvCard {
    id(db) { db.integer().primary(); }
    room_id(db) { db.integer(); }
    board_id(db) { db.integer().nullable(); }
    owner_id(db) { db.integer().nullable(); }
    title(db) { db.string(); }
    nickname(db) { db.string().nullable(); }
    pieces(db) { db.integer().default(0); }
    price(db) { db.decimal(10, 2).default(0); }
    credits(db) { db.integer().nullable(); }
    state(db) { db.string().default('new'); }
    due_at(db) { db.bigint().nullable(); }
    created_at(db) { db.bigint().default(0); }
    done(db) { db.boolean().default(false); }
}
class RvBoard {
    id(db) { db.integer().primary(); }
    room_id(db) { db.integer(); }
    owner_id(db) { db.integer().nullable(); }
    name(db) { db.string(); }
    open(db) { db.boolean().default(true); }
}
class RvVote {
    id(db) { db.integer().primary().auto(); }
    card_id(db) { db.integer(); }
    person(db) { db.string(); }
}
class RvSlot {
    day(db) { db.integer().primary(); }
    hour(db) { db.integer().primary(); }
    n(db) { db.integer().default(0); }
}

const own = (target) => target && { ...target, database: `mr_rowvalues_${process.pid}` };
const ENGINES = [
    { name: 'sqlite', envVar: '', target: { type: 'sqlite', connection: path.join(root, 'values.sqlite3') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: own(mysqlTarget()) },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: own(postgresTarget()) },
];

const CARDS = [
    { id: 1, room_id: 1, board_id: 1, owner_id: 7, title: 'long title here', pieces: 2, price: 1.5, credits: 5, due_at: 300, created_at: 10 },
    { id: 2, room_id: 1, board_id: 1, owner_id: 8, title: 'b', nickname: 'Bee', pieces: 3, price: 2, credits: 1, created_at: 20, done: true },
    { id: 3, room_id: 1, board_id: 2, title: 'cc', nickname: '', pieces: 1, price: 10, created_at: 30, state: 'old' },
    { id: 4, room_id: 2, board_id: 3, owner_id: 7, title: 'dddd', pieces: 5, price: 0.25, credits: 9, due_at: 5, created_at: 40 },
    { id: 5, room_id: 2, title: 'eee', pieces: 0, price: 4, credits: 2, created_at: 50, done: true },
];
const BOARDS = [
    { id: 1, room_id: 1, owner_id: 7, name: 'Ops', open: true },
    { id: 2, room_id: 1, owner_id: 9, name: 'Ideas', open: false },
    { id: 3, room_id: 1, owner_id: 7, name: 'Lost', open: true },
];

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    const it = (name, use) => test(`${eng.name}: ${name}`, { skip, timeout: 60000 }, async () => {
        class valuesContext extends masterrecord.context {
            constructor() { super(); this.env(eng.target); for (const model of [RvCard, RvBoard, RvVote, RvSlot]) this.dbset(model); }
        }
        const ctx = new valuesContext();
        await ctx.database.ensureCreated();
        try {
            await ctx.RvCard.insert(CARDS.map((c) => ({ ...c })));
            await ctx.RvBoard.insert(BOARDS.map((b) => ({ ...b })));
            for (const [card_id, person] of [[1, 'ann'], [1, 'bob'], [4, 'ann']]) await ctx.RvVote.insert({ card_id, person });
            await use(ctx);
        } finally {
            await ctx.database.ensureDeleted();
            await ctx.close();
        }
    });
    const ids = async (query) => (await query.pick('c => c.id').toList()).map((r) => r.id);
    const sorted = async (query) => (await ids(query)).sort((a, b) => a - b);

    it('conditions over a value that is worked out', async (ctx) => {
        const cards = (...args) => sorted(ctx.RvCard.where(...args));
        assert.deepEqual(await cards("c => (c.nickname ?? c.title) == $$", 'b'), []);
        assert.deepEqual(await cards("c => (c.nickname ?? c.title) == $$", 'Bee'), [2]);
        assert.deepEqual(await cards("c => (c.nickname ?? '') == ''"), [1, 3, 4, 5]);
        assert.deepEqual(await cards('c => (c.due_at ?? c.created_at) >= $$', 30), [1, 3, 5]);
        assert.deepEqual(await cards('c => (c.credits ?? $$) > 4 && c.room_id == $$', 6, 1), [1, 3]);
        assert.deepEqual(await cards('c => (c.owner_id ?? c.board_id) == null'), [5]);
        assert.deepEqual(await cards('c => (c.owner_id ?? c.board_id) != null'), [1, 2, 3, 4]);
        assert.deepEqual(await cards('c => c.title.length > $$', 3), [1, 4]);
        assert.deepEqual(await cards('c => c.title.length == 3 || c.title.length == 1'), [2, 5]);
        assert.deepEqual(await cards('c => (c.pieces + 1) * 2 >= c.credits + $$', 3), [2, 4]);
        assert.deepEqual(await cards('c => !((c.credits ?? 0) > 1)'), [2, 3]);
        await assert.rejects(async () => ctx.RvCard.where('c => c.nickname ?? c.title').toList(), /cannot read the condition/);
        await assert.rejects(async () => ctx.RvCard.where('c => c.title.length').toList(), /cannot read the condition/);
        await assert.rejects(async () => ctx.RvCard.where('c => c.nothing ?? 1 == 1').toList(), /nothing/);
    });

    it('a sort by a value and by a condition', async (ctx) => {
        assert.deepEqual(await ids(ctx.RvCard.orderBy('c => c.due_at ?? c.created_at')), [4, 2, 3, 5, 1]);
        assert.deepEqual(await ids(ctx.RvCard.orderByDescending((c) => c.title.length).thenBy('c => c.id')), [1, 4, 5, 3, 2]);
        assert.deepEqual(await ids(ctx.RvCard.where('c => c.room_id < $$', 9).orderByDescending('c => c.id == $$', 3).thenByDescending('c => c.pieces * c.price').thenBy('c => c.id').take(3)), [3, 2, 1]);
        assert.deepEqual(await ids(ctx.RvCard.orderByDescending('c => c.owner_id == $$ && c.room_id == $$', 7, 2).thenBy('c => c.id')), [4, 1, 2, 3, 5]);
        assert.deepEqual(await ids(ctx.RvCard.orderBy('c => c.credits + $$', 1, { nulls: 'last' })), [2, 5, 1, 4, 3]);
        assert.deepEqual(await ids(ctx.RvCard.orderByDescending('c => c.credits + $$', 1, { nulls: 'first' })), [3, 4, 1, 5, 2]);
        assert.equal((await ctx.RvCard.orderBy('c => c.due_at ?? c.created_at').last()).id, 1);
        assert.equal((await ctx.RvCard.orderBy('c => c.due_at ?? c.created_at').first()).id, 4);
        assert.throws(() => ctx.RvCard.orderBy('c => c.credits + $$'), /1 placeholder/);
        assert.throws(() => ctx.RvCard.orderBy('c => c.nothing ?? c.id'), /nothing/);
    });

    it('whereExists() and whereNotExists()', async (ctx) => {
        const cards = (query) => sorted(query);
        assert.deepEqual(await cards(ctx.RvCard.whereExists(ctx.RvVote, '(c, v) => v.card_id == c.id')), [1, 4]);
        assert.deepEqual(await cards(ctx.RvCard.whereNotExists(ctx.RvVote, '(c, v) => v.card_id == c.id')), [2, 3, 5]);
        assert.deepEqual(await cards(ctx.RvCard.where('c => c.room_id == $$', 1).whereExists(ctx.RvVote.where('v => v.person == $$', 'ann'), '(c, v) => v.card_id == c.id && c.pieces > $$', 1).where('c => c.id > $$', 0)), [1]);
        // Or of a join.
        const open = ctx.RvVote.join(ctx.RvCard, 'v => v.card_id', 'k => k.id').where('k => k.done == $$', false);
        assert.deepEqual(await sorted(ctx.RvBoard.whereExists(open, '(b, v, k) => k.board_id == b.id && k.room_id == b.room_id')), [1]);
        assert.equal(await ctx.RvCard.whereExists(ctx.RvVote, '(c, v) => v.card_id == c.id').count(), 2);
        assert.equal(await ctx.RvCard.whereNotExists(ctx.RvVote, '(c, v) => v.card_id == c.id').executeDelete(), 3);
        assert.deepEqual(await cards(ctx.RvCard), [1, 4]);
        assert.throws(() => ctx.RvCard.whereExists(ctx.RvVote, '(c, v) => v.nothing == c.id'), /nothing/);
    });

    it('takePer(): the first of each', async (ctx) => {
        assert.deepEqual(await ids(ctx.RvCard.orderByDescending('c => c.created_at').takePer(1, 'c => c.room_id')), [5, 3]);
        assert.deepEqual(await sorted(ctx.RvCard.where('c => c.id != $$', 5).orderBy('c => c.created_at').takePer(2, 'c => c.room_id')), [1, 2, 4]);
        assert.deepEqual(await sorted(ctx.RvCard.orderBy('c => c.title.length').takePer(1, 'c => c.room_id', 'c => c.done')), [2, 3, 4, 5]);
    });

    it('joins on a condition, and conditions over several tables', async (ctx) => {
        const pairs = ctx.RvCard.join(ctx.RvBoard, '(c, b) => c.board_id == b.id && c.room_id == b.room_id');
        assert.deepEqual(await sorted(pairs), [1, 2, 3]);
        assert.deepEqual(await sorted(pairs.where('(c, b) => c.owner_id == b.owner_id')), [1]);
        assert.deepEqual(await sorted(pairs.where('(c, b) => c.owner_id == b.owner_id || b.open == $$', false)), [1, 3]);
        assert.deepEqual(await sorted(ctx.RvCard.join(ctx.RvBoard, '(c, b) => c.board_id == b.id && b.open == $$', false).where('c => c.id > $$', 0)), [3]);
        const all = ctx.RvCard.leftJoin(ctx.RvBoard, '(c, b) => c.board_id == b.id && c.room_id == b.room_id').orderBy('c => c.id').pick('c => c.id', { board: 'b => b.name' });
        assert.deepEqual((await all.toList()).map((r) => r.board), ['Ops', 'Ops', 'Ideas', null, null]);
        assert.deepEqual(await ids(pairs.orderByDescending('b => b.id == $$', 2).thenByDescending('(c, b) => c.pieces + b.id')), [3, 2, 1]);
        // Its values stand in the order of the SQL.
        const many = ctx.RvCard.where('c => c.room_id == $$', 1)
            .join(ctx.RvBoard.where('b => b.open == $$', true), '(c, b) => c.board_id == b.id && b.name == $$', 'Ops')
            .where('(c, b) => c.owner_id == b.owner_id || c.pieces >= $$', 3)
            .orderBy('c => c.id == $$', 1);
        assert.deepEqual(await ids(many), [2, 1]);
        assert.throws(() => ctx.RvCard.join(ctx.RvBoard, '(c, b) => c.board_id == b.nothing'), /nothing/);
        assert.throws(() => pairs.where('(c, x) => c.id == x.id'), /x/);
    });

    it('distinct, counts, sums and groups of a join', async (ctx) => {
        const pairs = ctx.RvCard.join(ctx.RvBoard, 'c => c.board_id', 'b => b.id');
        assert.equal(await pairs.count(), 4);
        assert.equal(await pairs.exists(), true);
        assert.equal(await pairs.where('c => c.id == $$', 99).exists(), false);
        assert.deepEqual((await pairs.pick('b => b.name').distinct().orderBy('b => b.name').toList()).map((r) => r.name), ['Ideas', 'Lost', 'Ops']);
        assert.equal(await pairs.pick('b => b.name').distinct().count(), 3);
        assert.equal(await pairs.sum('c => c.pieces'), 11);
        assert.equal(Number(await pairs.sum('(c, b) => c.pieces * b.id')), 2 + 3 + 2 + 15);
        assert.equal(await pairs.countDistinct('c => c.owner_id'), 2);
        assert.equal(await pairs.max('c => c.due_at'), 300);
        assert.deepEqual(
            await ctx.RvBoard.leftJoin(ctx.RvCard, 'b => b.id', 'c => c.board_id').groupBy('b => b.id', { board: 'b => b.name' })
                .aggregate({ cards: ['count', 'c => c.id'], done: ['count', 'c => c.id', { when: ['c => c.done == $$', true] }], pieces: ['sum', 'c => c.pieces'] }, { orderBy: ['id'] }),
            [{ id: 1, board: 'Ops', cards: 2, done: 1, pieces: 5 }, { id: 2, board: 'Ideas', cards: 1, done: 0, pieces: 1 }, { id: 3, board: 'Lost', cards: 1, done: 0, pieces: 5 }],
        );
        assert.deepEqual(
            await pairs.where('c => c.pieces > $$', 1).groupBy('b => b.name').aggregate({ n: 'count' }, { having: { n: ['>', 1] } }),
            [{ name: 'Ops', n: 2 }],
        );
        assert.deepEqual(await pairs.aggregate({ n: 'count', same: ['count', null, { when: '(c, b) => c.owner_id == b.owner_id' }] }), { n: 4, same: 2 });
        // A join as the values of an IN.
        assert.deepEqual(await sorted(ctx.RvCard.where('c => c.id.any($$) && c.room_id == $$', pairs.where('b => b.open == $$', true).pick('c => c.id'), 1)), [1, 2]);
    });

    it('aggregate() of a table: over all rows, of a value, with a condition', async (ctx) => {
        const all = await ctx.RvCard.where('c => c.room_id == $$', 1).aggregate({
            n: 'count', worth: ['sum', 'c => c.pieces * c.price'], late: ['count', null, { when: ['c => c.due_at < $$ || c.done == $$', 500, true] }],
            last: ['max', 'c => c.due_at ?? c.created_at'], people: ['countDistinct', 'owner_id'],
        });
        assert.deepEqual({ ...all, worth: Number(all.worth) }, { n: 3, worth: 19, late: 2, last: 300, people: 2 });
        assert.deepEqual(await ctx.RvCard.where('c => c.id == $$', 99).aggregate({ n: 'count', most: ['max', 'pieces'] }), { n: 0, most: null });
        assert.equal(Number(await ctx.RvCard.sum('c => c.pieces * c.price')), 3 + 6 + 10 + 1.25);
        assert.equal(Number(await ctx.RvCard.where('c => c.id == $$', 99).sum('c => c.pieces * c.price')), 0);
        assert.equal(await ctx.RvCard.max('c => c.due_at ?? c.created_at'), 300);
        await assert.rejects(ctx.RvCard.aggregate({ n: 'count' }, { having: { n: 1 } }), /need groupBy/);
        await assert.rejects(ctx.RvCard.sum('c => c.pieces * c.nothing'), /nothing/);
    });

    it('executeUpdate() reckons, with limits, from the row and by a condition', async (ctx) => {
        const card = (id) => ctx.RvCard.asNoTracking().where('c => c.id == $$', id).single();
        assert.equal(await ctx.RvCard.where('c => c.room_id == $$', 1).executeUpdate({ credits: { decrement: 3, floor: 0 } }), 3);
        assert.deepEqual([(await card(1)).credits, (await card(2)).credits, (await card(3)).credits], [2, 0, 0]);
        await ctx.RvCard.where('c => c.id == $$', 4).executeUpdate({ credits: { increment: 5, ceiling: 10 }, pieces: { multiply: 4 } });
        assert.deepEqual([(await card(4)).credits, (await card(4)).pieces], [10, 20]);
        // Half a point on a column of whole numbers is rounded once, after it is added.
        await ctx.RvCard.where('c => c.id == $$', 4).executeUpdate({ credits: { increment: 0.75 } });
        assert.equal((await card(4)).credits, 11);
        await ctx.RvCard.where('c => c.id <= $$', 2).executeUpdate({
            credits: { from: 'c => c.pieces * c.price' },
            title: { from: ['c => c.nickname ?? $$', 'none'] },
            state: { when: ['c => c.done == $$', true], then: 'ready', else: { when: 'c => c.pieces >= 2', then: 'many' } },
            due_at: { when: 'c => c.done == true', then: null, else: { from: 'c => c.created_at + 1' } },
        });
        const [one, two] = [await card(1), await card(2)];
        assert.deepEqual([one.credits, one.title, one.state, Number(one.due_at)], [3, 'none', 'many', 11]);
        assert.deepEqual([two.credits, two.title, two.state, two.due_at], [6, 'Bee', 'ready', null]);
        // No else: the others keep what they have.
        await ctx.RvCard.executeUpdate({ state: { when: 'c => c.id == 5', then: 'five' } });
        assert.deepEqual((await ctx.RvCard.orderBy('c => c.id').pick('c => c.state').toList()).map((r) => r.state), ['many', 'ready', 'old', 'new', 'five']);
        // Each column is read as it was before the update, on every engine.
        await ctx.RvCard.where('c => c.id == $$', 4).executeUpdate({ pieces: { increment: 1 }, credits: { from: 'c => c.pieces + 0' } });
        assert.deepEqual([(await card(4)).pieces, (await card(4)).credits], [21, 20]);
        await assert.rejects(ctx.RvCard.executeUpdate({ title: { increment: 1 } }), /title/);
        await assert.rejects(ctx.RvCard.executeUpdate({ credits: { increment: 'x' } }), /number/);
        await assert.rejects(ctx.RvCard.executeUpdate({ credits: { from: 'c => c.nothing + 1' } }), /nothing/);
    });

    it('{ returning } gives the rows that were written', async (ctx) => {
        const taken = await ctx.RvCard.where('c => c.room_id == $$ && c.state == $$', 1, 'new').executeUpdate({ state: 'taken', pieces: { increment: 10 } }, { returning: ['c => c.id', 'c => c.pieces', { at: 'c => c.due_at' }, 'c => c.done'] });
        assert.deepEqual(taken.sort((a, b) => a.id - b.id), [{ id: 1, pieces: 12, at: 300, done: false }, { id: 2, pieces: 13, at: null, done: true }]);
        // The condition does not hold any more: whoever comes second gets nothing.
        assert.deepEqual(await ctx.RvCard.where('c => c.room_id == $$ && c.state == $$', 1, 'new').executeUpdate({ state: 'taken' }, { returning: true }), []);
        const [whole] = await ctx.RvCard.where('c => c.id == $$', 4).executeUpdate({ title: 'four' }, { returning: true });
        const { price, ...rest } = whole;
        assert.equal(Number(price), 0.25);
        assert.deepEqual(rest, { id: 4, room_id: 2, board_id: 3, owner_id: 7, title: 'four', nickname: null, pieces: 5, credits: 9, state: 'new', due_at: 5, created_at: 40, done: false });
        const gone = await ctx.RvCard.where('c => c.id > $$', 3).executeDelete({ returning: ['c => c.id', 'c => c.title'] });
        assert.deepEqual(gone.sort((a, b) => a.id - b.id), [{ id: 4, title: 'four' }, { id: 5, title: 'eee' }]);
        assert.equal(await ctx.RvCard.count(), 3);
        // Two columns are the key.
        await ctx.RvSlot.insert([{ day: 1, hour: 1 }, { day: 1, hour: 2 }, { day: 2, hour: 1 }]);
        const slots = await ctx.RvSlot.where('s => s.hour == $$', 1).executeUpdate({ n: { increment: 1 } }, { returning: true });
        assert.deepEqual(slots.sort((a, b) => a.day - b.day), [{ day: 1, hour: 1, n: 1 }, { day: 2, hour: 1, n: 1 }]);
        // Inside a transaction it is part of it.
        await assert.rejects(ctx.transaction(async () => {
            assert.equal((await ctx.RvSlot.executeDelete({ returning: true })).length, 3);
            throw new Error('back');
        }), /back/);
        assert.equal(await ctx.RvSlot.count(), 3);
        await assert.rejects(ctx.RvSlot.executeDelete({ return: true }), /no option 'return'/);
    });

    it('pick() takes a whole table, a value and a condition, also in a join', async (ctx) => {
        const one = await ctx.RvCard.where('c => c.id == $$', 1).pick('c => c', { size: 'c => c.title.length', pieces: 'c => c.pieces * 10' }).single();
        assert.deepEqual([Object.keys(one).length, one.title, one.size, one.pieces, one.done], [14, 'long title here', 15, 20, false], 'a named one takes the place of the column');
        const rows = await ctx.RvCard.where('c => c.id < $$', 4).orderBy('c => c.id')
            .pick('c => c.id', { at: 'c => c.due_at ?? c.created_at', called: ['c => c.nickname ?? $$', 'nobody'], mine: ['c => c.owner_id == $$ && c.done == false', 7], low: 'c => c.title.toLowerCase()' }).toList();
        assert.deepEqual(rows, [
            { id: 1, at: 300, called: 'nobody', mine: true, low: 'long title here' },
            { id: 2, at: 20, called: 'Bee', mine: false, low: 'b' },
            { id: 3, at: 30, called: '', mine: false, low: 'cc' },
        ]);
        const joined = await ctx.RvCard.join(ctx.RvBoard, 'c => c.board_id', 'b => b.id').where('c => c.id > $$', 1).orderBy('c => c.id')
            .pick('b => b', { card: 'c => c.id', same: ['(c, b) => c.owner_id == b.owner_id && c.pieces > $$', 4], who: ['(c, b) => c.nickname ?? b.name ?? $$', '-'] }).toList();
        assert.deepEqual(joined, [
            { id: 1, room_id: 1, owner_id: 7, name: 'Ops', open: true, card: 2, same: false, who: 'Bee' },
            { id: 2, room_id: 1, owner_id: 9, name: 'Ideas', open: false, card: 3, same: false, who: '' },
            { id: 3, room_id: 1, owner_id: 7, name: 'Lost', open: true, card: 4, same: true, who: 'Lost' },
        ]);
        assert.throws(() => ctx.RvCard.join(ctx.RvBoard, 'c => c.board_id', 'b => b.id').pick('b => b', 'c => c'), /two columns are named 'id'/);
        assert.throws(() => ctx.RvCard.pick({ a: 'c => c.nothing ?? c.id' }), /'nothing' is not a column/);
        assert.throws(() => ctx.RvCard.pick({ a: ['c => c.nickname ?? $$'] }), /1 placeholder/);
        // The values of the list and those of the conditions keep their places, also in a subquery.
        const ids = ctx.RvCard.join(ctx.RvBoard, 'c => c.board_id', 'b => b.id').where('b => b.name == $$', 'Ops').pick({ id: ['(c, b) => c.id ?? $$', 0] });
        assert.deepEqual(await sorted(ctx.RvCard.where('c => c.pieces > $$ && c.id.any($$)', 1, ids)), [1, 2]);
    });

    it('whereExists() on a join', async (ctx) => {
        await ctx.RvVote.insert([{ card_id: 1, person: 'Ops' }, { card_id: 2, person: 'x' }, { card_id: 4, person: 'Lost' }]);
        const joined = ctx.RvCard.join(ctx.RvBoard, 'c => c.board_id', 'b => b.id');
        assert.deepEqual(await sorted(joined.whereExists(ctx.RvVote, '(c, b, v) => v.card_id == c.id && v.person == b.name')), [1, 4]);
        assert.deepEqual(await sorted(joined.where('c => c.id < $$', 4).whereNotExists(ctx.RvVote.where('v => v.person != $$', 'y'), '(c, b, v) => v.card_id == c.id && v.person == b.name')), [2, 3]);
        assert.equal(await joined.whereExists(ctx.RvVote, '(b, v) => v.person == b.name && b.open == $$', true).where('c => c.pieces > $$', 2).count(), 2);
        assert.equal(await joined.whereNotExists(ctx.RvVote, '(c, v) => v.card_id == c.id').exists(), true);
        assert.throws(() => joined.whereExists(ctx.RvVote, '(v, w) => v.card_id == w.id'), /'w' is not a table of this join/);
    });

    it('.toLowerCase() in conditions, joins and sorting', async (ctx) => {
        await ctx.RvCard.where('c => c.id == $$', 3).executeUpdate({ title: 'CC', nickname: 'Ann@X.org' });
        assert.deepEqual(await sorted(ctx.RvCard.where('c => c.title.toLowerCase() == $$', 'cc')), [3]);
        assert.deepEqual(await sorted(ctx.RvCard.where('c => c.id > $$ && (c.nickname.toLowerCase() == $$ || c.title.toLowerCase() == $$)', 2, 'ann@x.org', 'eee')), [3, 5]);
        assert.deepEqual(await sorted(ctx.RvCard.where('c => c.title.toLowerCase() != $$', 'cc')), [1, 2, 4, 5]);
        assert.deepEqual(await sorted(ctx.RvCard.join(ctx.RvBoard, 'c => c.board_id', 'b => b.id').where('(c, b) => c.title.toLowerCase() == $$ || b.name.toLowerCase() == $$', 'cc', 'lost')), [3, 4]);
        assert.deepEqual(await ctx.RvCard.orderBy('c => c.title.toLowerCase()').pluck('id'), [2, 3, 4, 5, 1]);
        await assert.rejects(async () => ctx.RvCard.where('c => c.title.toUpperCase() == $$', 'CC').toList(), /can be called in it/);
        await assert.rejects(async () => ctx.RvCard.where('c => c.title.toLowerCase().like($$)', 'c%').toList(), /goes on a column|cannot read/);
    });

    it('upsert() with { returning } gives the rows it wrote', async (ctx) => {
        const ask = (row, more = {}) => ctx.RvBoard.upsert(row, { on: ['id'], returning: true, ...more });
        const made = await ask([{ id: 1, room_id: 5, name: 'other' }, { id: 9, room_id: 5, name: 'new' }], { update: false });
        assert.deepEqual(made, [{ id: 9, room_id: 5, owner_id: null, name: 'new', open: true }], 'the one that was there is not among them');
        assert.deepEqual(await ask({ id: 9, room_id: 6, name: 'again' }, { update: false }), []);
        assert.equal((await ctx.RvBoard.findById(9)).name, 'new');
        const both = await ask([{ id: 1, name: 'Ops 2', room_id: 1 }, { id: 10, name: 'ten', room_id: 1 }], { update: ['name'], returning: ['b => b.id', { size: 'b => b.name.length' }] });
        assert.deepEqual(both.sort((a, b) => a.id - b.id), [{ id: 1, size: 5 }, { id: 10, size: 3 }]);
        // Of ten who ask at the same time one gets it. Two columns can be the key.
        const got = await Promise.all(Array.from({ length: 10 }, (_, n) => ctx.RvSlot.upsert({ day: 3, hour: 4, n }, { on: ['day', 'hour'], update: false, returning: ['s => s.n'] })));
        assert.equal(got.flat().length, 1);
        await assert.rejects(ctx.transaction(async () => { assert.equal((await ask({ id: 11, room_id: 1, name: 'x' })).length, 1); throw new Error('back'); }), /back/);
        assert.equal(await ctx.RvBoard.where('b => b.id == $$', 11).exists(), false);
        assert.deepEqual(await ctx.RvBoard.upsert([], { on: ['id'], returning: true }), []);
        assert.equal(await ctx.RvBoard.upsert({ id: 12, room_id: 1, name: 'n' }, { on: ['id'] }), 1, 'without it: how many');
    });

    it('forUpdate() on a join and with a value', async (ctx) => {
        await ctx.transaction(async () => {
            assert.deepEqual(await sorted(ctx.RvCard.join(ctx.RvBoard, 'c => c.board_id', 'b => b.id').where('b => b.open == $$', true).forUpdate()), [1, 2, 4]);
            assert.equal((await ctx.RvCard.where('c => c.id == $$', 1).forUpdate().single()).id, 1);
        });
    });
}

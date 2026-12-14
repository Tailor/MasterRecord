/**
 * join() / leftJoin() with pick(), the same rows on every engine.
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

// Close every pool the contexts opened, or the MySQL/PostgreSQL pools keep the process alive.
after(() => context.closeAll());

class Room {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}
class Board {
    id(db) { db.integer().primary().auto(); }
    room_id(db) { db.integer().nullable(); }
    name(db) { db.string(); }
    archived(db) { db.boolean(); }
}
class Card {
    id(db) { db.integer().primary().auto(); }
    board_id(db) { db.integer().nullable(); }
    title(db) { db.string(); }
    points(db) { db.bigint(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-joins-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

// Rooms: 1 Ops, 2 "Sales, west". Boards: 1 Alpha (Ops), 2 Beta (Ops, archived), 3 Gamma (Sales, west), 4 Loose (no room).
// Cards: a1, a2 on Alpha; b1 on Beta; g1 on Gamma; x1 on no board.
async function seeded(eng) {
    const master = `joins_${eng.name}`;
    const ctxName = `JoinCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(Room); this.dbset(Board); this.dbset(Card); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => n : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const bool = eng.name === 'postgres' ? 'BOOLEAN' : 'INTEGER';
    const run = async (sql, params = []) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(sql).run(...params) : ctx.query(sql, params));
    const marks = (n) => Array.from({ length: n }, (_, i) => (eng.name === 'postgres' ? `$${i + 1}` : '?')).join(', ');
    for (const t of ['Card', 'Board', 'Room']) await run(`DROP TABLE IF EXISTS ${q(t)}`);
    await run(`CREATE TABLE ${q('Room')} (${q('id')} ${pk}, ${q('name')} VARCHAR(255))`);
    await run(`CREATE TABLE ${q('Board')} (${q('id')} ${pk}, ${q('room_id')} INTEGER NULL, ${q('name')} VARCHAR(255), ${q('archived')} ${bool})`);
    await run(`CREATE TABLE ${q('Card')} (${q('id')} ${pk}, ${q('board_id')} INTEGER NULL, ${q('title')} VARCHAR(255), ${q('points')} BIGINT)`);
    const f = eng.name === 'postgres' ? false : 0;
    const t = eng.name === 'postgres' ? true : 1;
    for (const r of [['Ops'], ['Sales, west']]) await run(`INSERT INTO ${q('Room')} (${q('name')}) VALUES (${marks(1)})`, r);
    for (const b of [[1, 'Alpha', f], [1, 'Beta', t], [2, 'Gamma', f], [null, 'Loose', f]]) await run(`INSERT INTO ${q('Board')} (${q('room_id')}, ${q('name')}, ${q('archived')}) VALUES (${marks(3)})`, b);
    for (const c of [[1, 'a1', 3], [1, 'a2', 5], [2, 'b1', 8], [3, 'g1', 13], [null, 'x1', 1]]) await run(`INSERT INTO ${q('Card')} (${q('board_id')}, ${q('title')}, ${q('points')}) VALUES (${marks(3)})`, c);
    return ctx;
}

const by = (key) => (a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    let ctx;
    const ready = async () => (ctx ||= await seeded(eng));

    test(`[${eng.name}] join() picks columns from both tables`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Card.where('c => c.title == $$', 'g1')
            .join(c.Board, 'c => c.board_id', 'b => b.id')
            .pick('c => c.title', { board: 'b => b.name' }, 'b => b.room_id')
            .toList();
        assert.deepEqual(rows, [{ title: 'g1', board: 'Gamma', room_id: 2 }]);
    });

    test(`[${eng.name}] without pick() a row has the main table's columns`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Card.where('c => c.title == $$', 'a1').join(c.Board, 'c => c.board_id', 'b => b.id').toList();
        assert.deepEqual(rows, [{ id: 1, board_id: 1, title: 'a1', points: 3 }]);
    });

    test(`[${eng.name}] numbers are numbers and booleans are booleans`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Card.where('c => c.title == $$', 'b1')
            .join(c.Board, 'c => c.board_id', 'b => b.id')
            .pick('c => c.points', 'b => b.archived', 'b => b.id')
            .toList();
        assert.deepEqual(rows, [{ points: 8, archived: true, id: 2 }]);
    });

    test(`[${eng.name}] leftJoin() keeps rows with no match, with null columns`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Card.where('c => c.title.any($$)', ['a1', 'x1'])
            .leftJoin(c.Board, 'c => c.board_id', 'b => b.id')
            .pick('c => c.title', { board: 'b => b.name' })
            .orderBy('c => c.title')
            .toList();
        assert.deepEqual(rows, [{ title: 'a1', board: 'Alpha' }, { title: 'x1', board: null }]);
    });

    test(`[${eng.name}] a joined query's own conditions go in ON, so a left join still keeps the row`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Card.where('c => c.title.any($$)', ['a1', 'b1'])
            .leftJoin(c.Board.where('b => b.archived == $$', false), 'c => c.board_id', 'b => b.id')
            .pick('c => c.title', { board: 'b => b.name' })
            .orderBy('c => c.title')
            .toList();
        assert.deepEqual(rows, [{ title: 'a1', board: 'Alpha' }, { title: 'b1', board: null }]);
    });

    test(`[${eng.name}] where() on the join filters the result: rows with no match`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Board.leftJoin(c.Card, 'b => b.id', 'c => c.board_id')
            .where('c => c.id == null')
            .pick('b => b.name')
            .toList();
        assert.deepEqual(rows, [{ name: 'Loose' }]);
    });

    test(`[${eng.name}] three tables, parameters on each in order, a comma value`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Card.where('c => c.points >= $$', 2)
            .join(c.Board.where('b => b.archived == $$', false), 'c => c.board_id', 'b => b.id')
            .join(c.Room.where('r => r.name == $$', 'Sales, west'), 'b => b.room_id', 'r => r.id')
            .where('c => c.title != $$', 'zz')
            .pick('c => c.title', { room: 'r => r.name' })
            .toList();
        assert.deepEqual(rows, [{ title: 'g1', room: 'Sales, west' }]);
    });

    test(`[${eng.name}] orderBy a joined column, thenBy, take and skip`, { skip }, async () => {
        const c = await ready();
        const q = () => c.Card.join(c.Board, 'c => c.board_id', 'b => b.id').pick('c => c.title', { board: 'b => b.name' })
            .orderByDescending('b => b.name').thenBy('c => c.title');
        assert.deepEqual((await q().toList()).map((r) => r.title), ['g1', 'b1', 'a1', 'a2']);
        assert.deepEqual((await q().take(2).toList()).map((r) => r.title), ['g1', 'b1']);
        assert.deepEqual((await q().skip(1).take(2).toList()).map((r) => r.title), ['b1', 'a1']);
        assert.deepEqual((await q().skip(3).toList()).map((r) => r.title), ['a2']);
    });

    test(`[${eng.name}] count() and single()`, { skip }, async () => {
        const c = await ready();
        assert.equal(await c.Card.join(c.Board.where('b => b.room_id == $$', 1), 'c => c.board_id', 'b => b.id').count(), 3);
        const one = await c.Card.where('c => c.title == $$', 'a2').join(c.Board, 'c => c.board_id', 'b => b.id').pick({ board: 'b => b.name' }).single();
        assert.deepEqual(one, { board: 'Alpha' });
        assert.equal(await c.Card.where('c => c.title == $$', 'none').join(c.Board, 'c => c.board_id', 'b => b.id').single(), null);
    });

    test(`[${eng.name}] a subquery inside a joined query`, { skip }, async () => {
        const c = await ready();
        const rooms = c.Room.where('r => r.name == $$', 'Ops').select('r => r.id');
        const rows = await c.Card.join(c.Board.where('b => b.room_id.any($$)', rooms), 'c => c.board_id', 'b => b.id')
            .pick('c => c.title').toList();
        assert.deepEqual(rows.sort(by('title')).map((r) => r.title), ['a1', 'a2', 'b1']);
    });

    test(`[${eng.name}] mistakes are named`, { skip }, async () => {
        const c = await ready();
        assert.throws(() => c.Card.join(c.Board, 'c => c.board_id', 'b => b.id').pick('c => c.id', 'b => b.id'), /two columns are named 'id'/);
        assert.throws(() => c.Card.join(c.Board, 'c => c.board_id', 'b => b.id').pick('z => z.id'), /'z' is not a table of this join/);
        assert.throws(() => c.Card.join(c.Board, 'c => c.board_id', 'b => b.nope'), /not a column of Board/);
        assert.throws(() => c.Card.join(c.Board.where('x => x.id == $$', 1), 'c => c.board_id', 'b => b.id'), /use the same name/);
    });
}

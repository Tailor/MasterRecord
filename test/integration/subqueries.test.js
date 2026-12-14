/**
 * IN / NOT IN with a list or a subquery, the same on every engine.
 *
 *   ctx.SubCard.where('c => c.board_id.any($$)', ctx.SubBoard.where('b => b.room_id == $$', 1).select('b => b.id'))
 *   ctx.SubCard.where('c => !c.board_id.any($$)', [1, 2])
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

class SubBoard {
    id(db) { db.integer().primary().auto(); }
    room_id(db) { db.integer(); }
    name(db) { db.string(); }
}
class SubCard {
    id(db) { db.integer().primary().auto(); }
    board_id(db) { db.integer(); }
    title(db) { db.string(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-subq-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

// Boards 1 and 2 are in room 1, board 3 in room 2 ("Ops, east" has a comma).
const BOARDS = [[1, 'Alpha'], [1, 'Beta'], [2, 'Ops, east']];
// Cards: two on board 1, one on board 2, two on board 3.
const CARDS = [[1, 'a1'], [1, 'a2'], [2, 'b1'], [3, 'c1'], [3, 'c2']];

async function seeded(eng) {
    const master = `subq_${eng.name}`;
    const ctxName = `SubqCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(SubBoard); this.dbset(SubCard); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => n : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (sql, params = []) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(sql).run(...params) : ctx.query(sql, params));
    const mark = (i) => (eng.name === 'postgres' ? `$${i}` : '?');
    for (const t of ['SubCard', 'SubBoard']) await run(`DROP TABLE IF EXISTS ${q(t)}`);
    await run(`CREATE TABLE ${q('SubBoard')} (${q('id')} ${pk}, ${q('room_id')} INTEGER, ${q('name')} VARCHAR(255))`);
    await run(`CREATE TABLE ${q('SubCard')} (${q('id')} ${pk}, ${q('board_id')} INTEGER, ${q('title')} VARCHAR(255))`);
    for (const [room, name] of BOARDS) await run(`INSERT INTO ${q('SubBoard')} (${q('room_id')}, ${q('name')}) VALUES (${mark(1)}, ${mark(2)})`, [room, name]);
    for (const [board, title] of CARDS) await run(`INSERT INTO ${q('SubCard')} (${q('board_id')}, ${q('title')}) VALUES (${mark(1)}, ${mark(2)})`, [board, title]);
    return ctx;
}

const titles = (rows) => rows.map((r) => r.title).sort();

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    let ctx;
    const ready = async () => (ctx ||= await seeded(eng));
    const boardsInRoom = (c, room) => c.SubBoard.where('b => b.room_id == $$', room).select('b => b.id');

    test(`[${eng.name}] .any() with a subquery is IN (SELECT …)`, { skip }, async () => {
        const c = await ready();
        assert.deepEqual(titles(await c.SubCard.where('c => c.board_id.any($$)', boardsInRoom(c, 1)).toList()), ['a1', 'a2', 'b1']);
    });

    test(`[${eng.name}] !.any() with a subquery is NOT IN (SELECT …)`, { skip }, async () => {
        const c = await ready();
        assert.deepEqual(titles(await c.SubCard.where('c => !c.board_id.any($$)', boardsInRoom(c, 1)).toList()), ['c1', 'c2']);
    });

    test(`[${eng.name}] !.any() with a list is NOT IN (…)`, { skip }, async () => {
        const c = await ready();
        assert.deepEqual(titles(await c.SubCard.where('c => !c.board_id.any($$)', [1, 3]).toList()), ['b1']);
    });

    test(`[${eng.name}] parameters before, inside and after a subquery stay in order`, { skip }, async () => {
        const c = await ready();
        const rows = await c.SubCard
            .where('c => c.title != $$ && c.board_id.any($$) && c.title != $$', 'a1', boardsInRoom(c, 1), 'b1')
            .toList();
        assert.deepEqual(titles(rows), ['a2']);
    });

    test(`[${eng.name}] a subquery in and(), with its own || and a comma value`, { skip }, async () => {
        const c = await ready();
        const inner = c.SubBoard.where('b => b.name == $$ || b.name == $$', 'Ops, east', 'Beta').select('b => b.id');
        const rows = await c.SubCard.where('c => c.id >= $$', 1).and('c => c.board_id.any($$)', inner).toList();
        assert.deepEqual(titles(rows), ['b1', 'c1', 'c2']);
    });

    test(`[${eng.name}] count() and groupBy().aggregate() with a subquery`, { skip }, async () => {
        const c = await ready();
        assert.equal(await c.SubCard.where('c => c.board_id.any($$)', boardsInRoom(c, 1)).count(), 3);
        const grouped = await c.SubCard.where('c => c.board_id.any($$)', boardsInRoom(c, 1)).groupBy('c => c.board_id').aggregate({ n: 'count' });
        assert.deepEqual(grouped.map((g) => [Number(g.board_id), Number(g.n)]), [[1, 2], [2, 1]]);
    });

    test(`[${eng.name}] two subqueries in one query`, { skip }, async () => {
        const c = await ready();
        const rows = await c.SubCard
            .where('c => c.board_id.any($$) && !c.board_id.any($$)', boardsInRoom(c, 1), c.SubBoard.where('b => b.name == $$', 'Alpha').select('b => b.id'))
            .toList();
        assert.deepEqual(titles(rows), ['b1']);
    });

    test(`[${eng.name}] a subquery must select one column, and only .any() takes a query`, { skip }, async () => {
        const c = await ready();
        assert.throws(() => c.SubCard.where('c => c.board_id.any($$)', c.SubBoard.where('b => b.room_id == $$', 1)), /select exactly one column/);
        assert.throws(() => c.SubCard.where('c => c.board_id == $$', boardsInRoom(c, 1)), /only be the value of \.any/);
    });
}

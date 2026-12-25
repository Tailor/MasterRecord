/**
 * pick() on one table, the first characters and the length of a text column,
 * bulkUpdate() in one statement, and a subquery in the first query of a
 * context; the same on every engine.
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

class PickBoard {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}
class PickCard {
    id(db) { db.integer().primary().auto(); }
    board_id(db) { db.integer().nullable(); }
    title(db) { db.string(); }
    story(db) { db.text().nullable(); }
    position(db) { db.integer(); }
    done(db) { db.boolean().nullable(); }
    size(db) { db.bigint().nullable(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-pick-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];
const LONG = 'Ünïcode — '.repeat(500);

function open(eng) {
    const master = `pick_${eng.name}`;
    const ctxName = `PickCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(PickBoard); this.dbset(PickCard); }
    } }[ctxName];
    return new Cls();
}

for (const eng of ENGINES) {
    const skip = eng.envVar && !process.env[eng.envVar] ? `set ${eng.envVar}` : false;
    let c;
    const sent = [];
    const ready = async () => {
        if (c) return c;
        c = open(eng);
        await c._ensureReady();
        const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
        const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
        const bool = eng.name === 'postgres' ? 'BOOLEAN' : 'INTEGER';
        const run = async (sql) => (eng.name === 'sqlite' ? c._SQLEngine.db.prepare(sql).run() : c.query(sql));
        for (const t of ['PickCard', 'PickBoard']) await run(`DROP TABLE IF EXISTS ${q(t)}`);
        await run(`CREATE TABLE ${q('PickBoard')} (${q('id')} ${pk}, ${q('name')} VARCHAR(255))${eng.name === 'mysql' ? ' CHARACTER SET utf8mb4' : ''}`);
        await run(`CREATE TABLE ${q('PickCard')} (${q('id')} ${pk}, ${q('board_id')} INTEGER NULL, ${q('title')} VARCHAR(255), ${q('story')} TEXT NULL, ${q('position')} INTEGER, ${q('done')} ${bool} NULL, ${q('size')} BIGINT NULL)${eng.name === 'mysql' ? ' CHARACTER SET utf8mb4' : ''}`);
        await c.PickBoard.insert([{ name: 'A' }, { name: 'B' }]);
        await c.PickCard.insert([
            { board_id: 1, title: 'one', story: LONG, position: 0, done: true, size: 9007199254 },
            { board_id: 1, title: 'two', story: 'short', position: 1, done: false, size: null },
            { board_id: 1, title: 'three', story: null, position: 2, done: null, size: 0 },
            { board_id: 2, title: 'four', story: '', position: 3, done: true, size: 1 },
        ]);
        c.on('command', (e) => sent.push(e.sql || e.commandText || JSON.stringify(e)));
        return c;
    };

    test(`[${eng.name}] pick() on one table: names, types, order and paging`, { skip }, async () => {
        const x = await ready();
        const rows = await x.PickCard.where('p => p.board_id == $$', 1).orderByDescending('p => p.position').skip(1).take(2)
            .pick('p => p.id', { name: 'p => p.title', finished: p => p.done, bytes: p => p.size }).toList();
        assert.deepEqual(rows, [{ id: 2, name: 'two', finished: false, bytes: null }, { id: 1, name: 'one', finished: true, bytes: 9007199254 }]);
        assert.equal(Object.getPrototypeOf(rows[0]), Object.prototype);
    });

    test(`[${eng.name}] pick() cuts and measures text in the database`, { skip }, async () => {
        const x = await ready();
        sent.length = 0;
        const rows = await x.PickCard.where('p => p.board_id == $$', 1).orderBy('p => p.id')
            .pick('p => p.id', { start: p => p.story.slice(0, 12), middle: p => p.story.slice(2, 5), rest: p => p.story.slice(4990), none: p => p.story.slice(3, 1), chars: p => p.story.length }).toList();
        assert.deepEqual(rows, [
            { id: 1, start: LONG.slice(0, 12), middle: LONG.slice(2, 5), rest: LONG.slice(4990), none: '', chars: LONG.length },
            { id: 2, start: 'short', middle: 'ort', rest: '', none: '', chars: 5 },
            { id: 3, start: null, middle: null, rest: null, none: null, chars: null },
        ]);
        assert.equal(sent.length, 1);
        assert.match(sent[0], /SUBSTR\(.*, 1, 12\)/);
        assert.deepEqual(await x.PickCard.where('p => p.title == $$', 'four').pick({ start: 'p => p.story.slice(0, 5)', chars: 'p => (p.story.length)' }).toList(), [{ start: '', chars: 0 }]);
    });

    test(`[${eng.name}] pick() with no where, distinct, first, single, count and an IN subquery`, { skip }, async () => {
        const x = await ready();
        assert.equal((await x.PickCard.pick('p => p.title').toList()).length, 4);
        assert.deepEqual((await x.PickCard.distinct().orderBy('p => p.board_id').pick('p => p.board_id').toList()).map(r => r.board_id), [1, 2]);
        assert.deepEqual(await x.PickCard.pick('p => p.title').first(), { title: 'one' });
        assert.deepEqual(await x.PickCard.where('p => p.id == $$', 2).pick('p => p.title').single(), { title: 'two' });
        assert.equal(await x.PickCard.where('p => p.id == $$', 99).pick('p => p.title').single(), null);
        assert.deepEqual(await x.PickCard.where('p => p.board_id.any($$) && p.title != $$', x.PickBoard.where('b => b.name == $$', 'A').select('b => b.id'), 'one')
            .orderBy('p => p.id').pick('p => p.title').toList(), [{ title: 'two' }, { title: 'three' }]);
    });

    test(`[${eng.name}] a join's pick() cuts and measures text too`, { skip }, async () => {
        const x = await ready();
        assert.deepEqual(await x.PickCard.where('p => p.id.any($$)', [1, 4]).join(x.PickBoard, 'p => p.board_id', 'b => b.id')
            .pick({ board: 'b => b.name', initial: 'b => b.name.slice(0, 1)', start: 'p => p.story.slice(0, 3)', chars: 'p => p.story.length' }).orderBy('p => p.id').toList(),
        [{ board: 'A', initial: 'A', start: LONG.slice(0, 3), chars: LONG.length }, { board: 'B', initial: 'B', start: '', chars: 0 }]);
    });

    test(`[${eng.name}] take(0) reads no rows`, { skip }, async () => {
        const x = await ready();
        const cards = () => x.PickCard.where('p => p.id > $$', 0).orderBy('p => p.id');
        for (const none of [await cards().take(0).toList(), await cards().skip(1).take(0).toList(), await cards().take(0).toObjectList(), await cards().take(0).pick('p => p.id').toList(),
            await x.PickCard.take(0).groupBy('p => p.board_id').aggregate({ n: 'count' }), await x.PickCard.join(x.PickBoard, 'p => p.board_id', 'b => b.id').take(0).toList()]) assert.deepEqual(none, []);
        assert.equal((await cards().skip(1).toList()).length, 3);
        assert.equal((await x.PickCard.take(0).first()).id, 1);
    });

    test(`[${eng.name}] what cannot be read says so`, { skip }, async () => {
        const x = await ready();
        assert.throws(() => x.PickCard.pick(p => p.story.length), /give it a name/);
        assert.throws(() => x.PickCard.pick({ a: p => p.size.length }), /needs a text column; 'size' is bigint/);
        assert.throws(() => x.PickCard.pick({ a: p => p.story.slice(-3) }), /whole numbers/);
        assert.throws(() => x.PickCard.pick({ a: p => p.story.trim() }), /whole numbers/);
        assert.throws(() => x.PickCard.pick('p => p.title', 'p => p.title'), /two columns are named 'title'/);
        assert.throws(() => x.PickCard.pick('p => p.nothing'), /not a column of PickCard/);
        assert.throws(() => x.PickCard.pick(), /at least one column/);
        assert.throws(() => x.PickCard.select(p => [p.id, p.story.length]), /use pick\(/);
        assert.throws(() => x.PickCard.select(p => [p.id, p.story.slice(0, 3)]), /use pick\(/);
        assert.throws(() => x.PickCard.groupBy(p => p.story.length), /would be ignored/);
        await assert.rejects(async () => x.PickCard.join(x.PickBoard, p => p.board_id, b => b.id).orderBy(b => b.name.trim()).toList(), /trim/);
        for (const early of [q => q.take(1), q => q.orderBy('p => p.id'), q => q.pick('p => p.id')]) {
            assert.throws(() => early(x.PickCard.where('p => p.id == 1')).join(x.PickBoard, 'p => p.board_id', 'b => b.id'), /go after join\(\)/);
        }
        await assert.rejects(async () => x.PickCard.select('p => p.id').pick('p => p.id').toList(), /cannot be combined/);
    });

    test(`[${eng.name}] bulkUpdate() gives each row its own values in one statement`, { skip }, async () => {
        const x = await ready();
        sent.length = 0;
        await x.bulkUpdate('PickCard', [{ id: 1, position: 7, title: "o'ne" }, { id: 2, title: 'two?', position: -1 }, { id: 3, position: null, title: '' }]);
        assert.equal(sent.filter(s => /UPDATE/.test(s)).length, 1);
        const rows = () => x.PickCard.orderBy('p => p.id').pick('p => p.title', 'p => p.position', 'p => p.done').toList();
        assert.deepEqual(await rows(), [{ title: "o'ne", position: 7, done: true }, { title: 'two?', position: -1, done: false }, { title: '', position: null, done: null }, { title: 'four', position: 3, done: true }]);
        // Booleans, a row given twice (the last wins), an operation, and rows with other columns.
        await x.bulkUpdate('PickCard', [{ id: 1, done: false }, { id: 2, done: true }, { id: 1, done: null }, { id: 4, position: { increment: 2 } }, { id: 3, position: 2 }, { id: 2 }]);
        assert.deepEqual((await rows()).map(r => [r.position, r.done]), [[7, null], [-1, true], [2, null], [5, true]]);
        await assert.rejects(x.bulkUpdate('PickCard', [{ id: 1, position: 100 }, { id: 99, position: 100 }]), /PickCard with id 99 not found/);
        await x.bulkUpdate('PickCard', [{ id: 98, position: 100 }, { id: 4, position: 5 }, { id: 97, title: 'x' }], { missing: 'skip' });
        await assert.rejects(x.bulkUpdate('PickCard', [{ id: 1, position: 1 }], { missing: 'no' }), /'throw' or 'skip'/);
        await assert.rejects(x.bulkUpdate('PickCard', [{ id: 1, board_id: 5 }, { id: 2, id2: 5 }]), /'id2' is not a column/);
        assert.deepEqual((await rows()).map(r => r.position), [7, -1, 2, 5], 'a refused batch changes nothing');
    });

    test(`[${eng.name}] bulkUpdate() in an open transaction`, { skip }, async () => {
        const x = await ready();
        const positions = async () => (await x.PickCard.where('p => p.id.any($$)', [1, 2]).orderBy('p => p.id').pick('p => p.position').toList()).map(r => r.position);
        await x.PickCard.where('p => p.id.any($$)', [1, 2]).executeUpdate({ position: 0 });
        await x.transaction(async () => {
            await x.bulkUpdate('PickCard', [{ id: 1, position: 1 }, { id: 2, position: 1 }]);
            await assert.rejects(x.bulkUpdate('PickCard', [{ id: 1, position: 2 }, { id: 99, position: 2 }]), /id 99 not found/);
            assert.deepEqual(await positions(), [1, 1], 'the refused call is undone, the one before it is not');
            await x.PickCard.where('p => p.id == 2').executeUpdate({ position: 3 });
        });
        assert.deepEqual(await positions(), [1, 3]);
        await assert.rejects(x.transaction(async () => { await x.bulkUpdate('PickCard', [{ id: 1, position: 8 }, { id: 2, position: 8 }]); throw new Error('undo'); }), /undo/);
        assert.deepEqual(await positions(), [1, 3]);
    });

    test(`[${eng.name}] bulkUpdate() of 1,200 rows`, { skip }, async () => {
        const x = await ready();
        await x.PickCard.upsert(Array.from({ length: 1200 }, (_, i) => ({ id: 1000 + i, board_id: 9, title: `t${i}`, position: 0 })), { on: ['id'] });
        sent.length = 0;
        await x.bulkUpdate('PickCard', Array.from({ length: 1200 }, (_, i) => ({ id: 1000 + i, position: 1200 - i })));
        assert.equal(sent.filter(s => /UPDATE/.test(s)).length, 3);
        assert.equal(await x.PickCard.where('p => p.board_id == 9 && p.position == 0').count(), 0);
        assert.deepEqual(await x.PickCard.where('p => p.board_id == 9').orderBy('p => p.position').take(2).pick('p => p.title').toList(), [{ title: 't1199' }, { title: 't1198' }]);
        await x.PickCard.where('p => p.board_id == 9').executeDelete();
    });

    test(`[${eng.name}] a subquery works in the first query of a context, once`, { skip }, async () => {
        await ready();
        const boards = (d, name) => d.PickBoard.where('b => b.name == $$', name).select('b => b.id');
        // Nested, with values before, inside and after it, as the first thing each new context does.
        const first = (d) => d.PickCard.where('p => p.id > $$ && p.board_id.any($$) && p.id != $$', 0, d.PickBoard.where('b => b.name != $$ && b.id.any($$)', 'zzz', boards(d, 'A')).select('b => b.id'), 3);
        const steps = {
            list: async (d) => (await first(d).orderBy('p => p.id').pick('p => p.id').toList()).map(r => r.id),
            tracked: async (d) => (await first(d).orderBy('p => p.id').toList()).map(r => r.id),
            count: async (d) => first(d).count(),
            joined: async (d) => (await first(d).join(d.PickBoard, 'p => p.board_id', 'b => b.id').where('b => b.name == $$', 'A').pick('p => p.id').orderBy('p => p.id').toList()).map(r => r.id),
            grouped: async (d) => (await first(d).groupBy('p => p.board_id').aggregate({ n: 'count' }, { having: { n: ['>', 1] } })).map(r => Number(r.n)),
            updated: async (d) => first(d).executeUpdate({ board_id: 1 }),
        };
        const want = { list: [1, 2], tracked: [1, 2], count: 2, joined: [1, 2], grouped: [2], updated: 2 };
        for (const [name, step] of Object.entries(steps)) {
            await context.closeAll();   // as in a new process: nothing connected yet
            const d = open(eng);
            if (eng.name === 'postgres') assert.ok(!d._SQLEngine, 'not connected yet');
            assert.deepEqual(await step(d), want[name], name);
        }
        const d = open(eng);
        const once = boards(d, 'A');
        assert.equal(await d.PickCard.where('p => p.board_id.any($$)', once).count(), 3);
        assert.equal(await d.PickCard.where('p => p.board_id.any($$)', once).count(), 3, 'the same subquery again');
    });
}

/**
 * The same query gives the same rows on every engine.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js).
 *
 * Before 1.32.5 PostgreSQL ignored `||` groups (and MySQL did in and()):
 * every condition was joined with AND, so `a == 1 || a == 3` matched nothing
 * while SQLite matched both. Apps on PostgreSQL worked around it with raw
 * SQL. `a && (b || c)` failed on every engine: the parser split `(b || c)`
 * into `(b` and `c)`.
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

class Item {
    id(db) { db.integer().primary().auto(); }
    project_id(db) { db.integer(); }
    metric(db) { db.string(); }
    team(db) { db.string().nullable(); }
    value(db) { db.integer(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-parity-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

const ROWS = [
    { project_id: 1, metric: 'a', team: 'red', value: 1 },
    { project_id: 1, metric: 'b', team: null, value: 2 },
    { project_id: 1, metric: 'c', team: 'red', value: 4 },
    { project_id: 2, metric: 'a', team: 'blue', value: 8 },
    { project_id: 1, metric: 'Acme, Inc.', team: 'green', value: 16 },
];

async function seeded(eng) {
    const master = `parity_${eng.name}`;
    const ctxName = `ParityCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(Item); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => n : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (sql, params = []) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(sql).run(...params) : ctx._SQLEngine.exec ? ctx._SQLEngine.exec(sql, params) : ctx.query(sql, params));
    await run(`DROP TABLE IF EXISTS ${q('Item')}`);
    await run(`CREATE TABLE ${q('Item')} (${q('id')} ${pk}, ${q('project_id')} INTEGER, ${q('metric')} VARCHAR(255), ${q('team')} VARCHAR(255) NULL, ${q('value')} INTEGER)`);
    for (const r of ROWS) {
        const marks = eng.name === 'postgres' ? '$1, $2, $3, $4' : '?, ?, ?, ?';
        await run(`INSERT INTO ${q('Item')} (${q('project_id')}, ${q('metric')}, ${q('team')}, ${q('value')}) VALUES (${marks})`, [r.project_id, r.metric, r.team, r.value]);
    }
    return ctx;
}

const values = (rows) => rows.map((r) => Number(r.value)).sort((x, y) => x - y);

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    let ctx;
    const ready = async () => (ctx ||= await seeded(eng));
    const scoped = async () => (await ready()).Item.where('r => r.project_id == $$', 1);

    test(`[${eng.name}] an || group in where() matches either side`, { skip }, async () => {
        const c = await ready();
        assert.deepEqual(values(await c.Item.where('r => r.metric == $$ || r.metric == $$', 'a', 'c').toList()), [1, 4, 8]);
    });

    test(`[${eng.name}] an || group beside an && condition is parenthesised`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Item.where('r => r.project_id == $$ && (r.metric == $$ || r.metric == $$)', 1, 'a', 'c').toList();
        assert.deepEqual(values(rows), [1, 4]);
    });

    test(`[${eng.name}] two || groups joined by && are each parenthesised`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Item.where('r => (r.metric == $$ || r.metric == $$) && (r.project_id == $$ || r.value == $$)', 'a', 'c', 2, 4).toList();
        assert.deepEqual(values(rows), [4, 8]);
    });

    test(`[${eng.name}] a || (b && c): an AND group inside an OR group (keyset cursor)`, { skip }, async () => {
        const c = await ready();
        // value < 4 || (value == 4 && id < 9): rows 1, 2 and 4 (id 3, value 4)
        const rows = await (await scoped()).and('r => r.value < $$ || (r.value == $$ && r.id < $$)', 4, 4, 9).toList();
        assert.deepEqual(values(rows), [1, 2, 4]);
        // the same with the AND group first, and inside where()
        assert.deepEqual(values(await c.Item.where('r => (r.project_id == $$ && r.metric == $$) || r.value == $$', 2, 'a', 16).toList()), [8, 16]);
        // two AND groups in one OR group, then another condition
        const two = await c.Item.where('r => (r.metric == $$ && r.project_id == $$) || (r.metric == $$ && r.team == null)', 'a', 2, 'b').and('r => r.value > $$', 0).toList();
        assert.deepEqual(values(two), [2, 8]);
        assert.equal(await c.Item.where('r => r.value < $$ || (r.value == $$ && r.id < $$)', 2, 16, 99).count(), 2);
    });

    test(`[${eng.name}] x == null || !x.any($$): the negation stays on the .any()`, { skip }, async () => {
        const c = await ready();
        const rows = await c.Item.where('r => r.team == null || !r.team.any($$)', ['red', 'blue']).toList();
        assert.deepEqual(values(rows), [2, 16]);
        const sub = c.Item.where('r => r.project_id == $$', 2).select('r => r.team');
        assert.deepEqual(values(await c.Item.where('r => r.team == null || !r.team.any($$)', sub).toList()), [1, 2, 4, 16]);
        assert.deepEqual(values(await c.Item.where('r => r.team == null || r.team.any($$)', ['green']).toList()), [2, 16]);
    });

    test(`[${eng.name}] r.a > r.b compares two columns of the same row`, { skip }, async () => {
        const c = await ready();
        // value vs project_id: (1,1) (2,1) (4,1) (8,2) (16,1)
        assert.deepEqual(values(await c.Item.where('r => r.value > r.project_id').toList()), [2, 4, 8, 16]);
        assert.deepEqual(values(await c.Item.where('r => r.value == r.project_id').toList()), [1]);
        assert.equal(await c.Item.where('r => r.metric == $$', 'a').and('r => r.value <= r.project_id || r.value > $$', 4).count(), 2);
        // a conditional update that only touches rows still under their limit, in one statement
        const n = await c.Item.where('r => r.metric == $$ && r.value < r.project_id', 'a').executeUpdate({ team: 'claimed' });
        assert.equal(n, 0);
        const m = await c.Item.where('r => r.metric == $$ && r.project_id <= r.value', 'a').executeUpdate({ team: { ifNull: 'x' } });
        assert.equal(m, 2);
    });

    test(`[${eng.name}] a group nested two levels deep is refused with a clear error`, { skip }, async () => {
        const c = await ready();
        await assert.rejects(async () => c.Item.where('r => r.value == $$ || (r.value == $$ && (r.id == $$ || r.id == $$))', 1, 2, 3, 4).toList(), /nests groups too deeply/);
    });

    test(`[${eng.name}] an || group in and() matches either side`, { skip }, async () => {
        assert.deepEqual(values(await (await scoped()).and('r => r.metric == $$ || r.metric == $$', 'a', 'c').toList()), [1, 4]);
    });

    test(`[${eng.name}] an || group counts the same as it lists`, { skip }, async () => {
        assert.equal(await (await scoped()).and('r => r.metric == $$ || r.value >= $$', 'b', 4).count(), 3);
    });

    test(`[${eng.name}] .any() in and(), listed, counted and grouped`, { skip }, async () => {
        assert.deepEqual(values(await (await scoped()).and('r => r.metric.any($$)', ['a', 'b']).toList()), [1, 2]);
        assert.equal(await (await scoped()).and('r => r.metric.any($$)', ['a', 'b']).count(), 2);
        const grouped = await (await scoped()).and('r => r.metric.any($$)', ['a', 'b']).groupBy('r => r.metric').aggregate({ total: ['sum', 'value'] });
        assert.deepEqual(grouped.map((g) => [g.metric, Number(g.total)]), [['a', 1], ['b', 2]]);
    });

    test(`[${eng.name}] a value with a comma is one value`, { skip }, async () => {
        assert.deepEqual(values(await (await scoped()).and('r => r.metric == $$', 'Acme, Inc.').toList()), [16]);
    });

    test(`[${eng.name}] == null and != null`, { skip }, async () => {
        assert.deepEqual(values(await (await scoped()).and('r => r.team == null').toList()), [2]);
        assert.deepEqual(values(await (await scoped()).and('r => r.team != null').toList()), [1, 4, 16]);
    });
}

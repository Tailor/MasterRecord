/**
 * Cross-engine tests for 1.37.0:
 *  - arithmetic in a condition (`b.used + b.held + $$ <= b.limit`), in where(), count() and executeUpdate();
 *  - a condition masterrecord cannot read throws instead of being dropped or read as IS NOT NULL;
 *  - an id set by hand before add() is kept on every engine, single and batched.
 *
 * SQLite always runs; MySQL/PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set.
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

class ArBudget {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    used(db) { db.integer(); }
    held(db) { db.integer(); }
    limit_tokens(db) { db.integer(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-arith-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function fresh(eng) {
    const master = `arith_${eng.name}`;
    const ctxName = `ArithCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(ArBudget); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    await run(`DROP TABLE IF EXISTS ${q('ArBudget')}`);
    await run(`CREATE TABLE ${q('ArBudget')} (${q('id')} ${pk}, ${q('name')} VARCHAR(50) NOT NULL, ${q('used')} INTEGER NOT NULL, ${q('held')} INTEGER NOT NULL, ${q('limit_tokens')} INTEGER NOT NULL)`);
    return ctx;
}

async function seed(ctx) {
    for (const [name, used, held, limit] of [['a', 10, 5, 20], ['b', 0, 0, 3], ['c', 7, 7, 14]]) {
        const r = ctx.ArBudget.new();
        r.name = name; r.used = used; r.held = held; r.limit_tokens = limit;
        ctx.ArBudget.add(r);
    }
    await ctx.saveChanges();
}

const names = (rows) => rows.map((r) => r.name).sort();

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`[${eng.name}] arithmetic in a condition: col + col + $$ <= col, and $$ on the left`, { skip }, async () => {
        const ctx = await fresh(eng);
        await seed(ctx);
        // a: 10+5+5=20 <= 20 yes; b: 0+0+5 <= 3 no; c: 7+7+5=19 <= 14 no
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.used + b.held + $$ <= b.limit_tokens', 5).toList()), ['a']);
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.limit_tokens - b.used - b.held >= $$', 0).toList()), ['a', 'b', 'c']);
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.limit_tokens - b.used - b.held > 0').toList()), ['a', 'b']);
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.held * 2 == b.limit_tokens').toList()), ['c']);
        assert.deepEqual(names(await ctx.ArBudget.where('b => $$ > b.used', 5).toList()), ['b']);
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.used + -3 > $$', 5).toList()), ['a']);
        // in an OR group and with and()
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.name == $$ || b.used + b.held >= b.limit_tokens', 'b').toList()), ['b', 'c']);
        assert.equal(await ctx.ArBudget.where('b => b.used + b.held < b.limit_tokens').and('b => b.name != $$', 'b').count(), 1);
    });

    test(`[${eng.name}] one conditional update reserves only while it fits`, { skip }, async () => {
        const ctx = await fresh(eng);
        await seed(ctx);
        const reserve = (name, n) => ctx.ArBudget
            .where('b => b.name == $$ && b.used + b.held + $$ <= b.limit_tokens', name, n)
            .executeUpdate({ held: { increment: n } });
        assert.equal(await reserve('b', 2), 1);
        assert.equal(await reserve('b', 2), 0); // 0+2+2 > 3
        assert.equal(await reserve('b', 1), 1);
        const b = await ctx.ArBudget.where('b => b.name == $$', 'b').single();
        assert.equal(Number(b.held), 3);
    });

    test(`[${eng.name}] a condition masterrecord cannot read throws, never dropped`, { skip }, async () => {
        const ctx = await fresh(eng);
        await seed(ctx);
        await assert.rejects(async () => ctx.ArBudget.where('b => b.used / b.held > 1').toList(), /cannot read the condition/);
        await assert.rejects(async () => ctx.ArBudget.where('b => b.used + other.x > 1').toList(), /cannot read the condition/);
        await assert.rejects(async () => ctx.ArBudget.where("b => b.used + 'x' > 1").toList(), /cannot read the condition/);
        await assert.rejects(async () => ctx.ArBudget.where('b => (b.used + b.held) > 1').toList(), /cannot read the condition/);
        // negated arithmetic is NOT (...)
        assert.deepEqual(names(await ctx.ArBudget.where('b => !(b.used + b.held >= b.limit_tokens)').toList()), ['a', 'b']);
        // plain conditions still read the usual way
        assert.deepEqual(names(await ctx.ArBudget.where("b => b.name == 'a-b' || b.name == $$", 'c').toList()), ['c']);
    });

    test(`[${eng.name}] an id set by hand before add() is kept, single and batched`, { skip }, async () => {
        const ctx = await fresh(eng);
        const one = ctx.ArBudget.new();
        Object.assign(one, { id: 41, name: 'one', used: 0, held: 0, limit_tokens: 1 });
        ctx.ArBudget.add(one);
        await ctx.saveChanges();
        assert.equal(Number(one.id), 41);
        for (const [id, name] of [[50, 'x'], [60, 'y']]) {
            const r = ctx.ArBudget.new();
            Object.assign(r, { id, name, used: 0, held: 0, limit_tokens: 1 });
            ctx.ArBudget.add(r);
        }
        await ctx.saveChanges();
        const rows = await ctx.ArBudget.orderBy('b => b.id').toList();
        assert.deepEqual(rows.map((r) => [Number(r.id), r.name]), [[41, 'one'], [50, 'x'], [60, 'y']]);
        // rows added afterwards without an id still get one past the highest
        const next = ctx.ArBudget.new();
        Object.assign(next, { name: 'next', used: 0, held: 0, limit_tokens: 1 });
        ctx.ArBudget.add(next);
        await ctx.saveChanges();
        assert.ok(Number(next.id) > 60, `next id ${next.id} must be past 60`);
    });
}

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    test(`[${eng.name}] two any() in one || group, lists and subqueries, and a lone (a && b)`, { skip }, async () => {
        const ctx = await fresh(eng);
        await seed(ctx);
        const L = (n, extra) => Array.from({ length: n }, (_, i) => `zz${i}`).concat(extra);
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.name.any($$) || b.used.any($$)', L(6, ['a']), [0, 900, 901, 902, 903, 904]).toList()), ['a', 'b']);
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.name.any($$) || b.used.any($$)', L(40, ['c']), L(0, [0])).toList()), ['b', 'c']);
        const sub1 = ctx.ArBudget.where('x => x.used == $$', 10).select('x => x.id');
        const sub2 = ctx.ArBudget.where('x => x.used == $$', 7).select('x => x.id');
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.id.any($$) || b.id.any($$)', sub1, sub2).toList()), ['a', 'c']);
        assert.deepEqual(names(await ctx.ArBudget.where('b => b.used >= $$', 0).and('b => (b.name != $$ && b.held < $$)', 'a', 6).toList()), ['b']);
    });
}

/**
 * Conditions nested to any depth give the same rows on every engine, and the
 * rows JavaScript's own precedence and parentheses ask for.
 *
 * Before 1.46.0 a group inside a group inside a group was refused when the query
 * ran, `!(a == 1)` matched the rows where a IS 1, `a && b || c` was read as
 * `a && (b || c)`, and a condition masterrecord could not read was left out, so
 * the query matched every row.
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

class NestedItem {
    id(db) { db.integer().primary().auto(); }
    project_id(db) { db.integer(); }
    metric(db) { db.string(); }
    team(db) { db.string().nullable(); }
    value(db) { db.integer(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-nested-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

// Every mix of project 1-3, metric a-c, team (or none) and a value of its own: 1, 2, 3, ...
const ROWS = [];
for (const project_id of [1, 2, 3]) for (const metric of ['a', 'b', 'R && D']) for (const team of [null, 'red', 'blue']) ROWS.push({ project_id, metric, team, value: ROWS.length + 1 });

async function seeded(eng) {
    const master = `nested_${eng.name}`;
    const ctxName = `NestedCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(NestedItem); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => n : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (sql, params = []) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(sql).run(...params) : ctx._SQLEngine.exec ? ctx._SQLEngine.exec(sql, params) : ctx.query(sql, params));
    await run(`DROP TABLE IF EXISTS ${q('NestedItem')}`);
    await run(`CREATE TABLE ${q('NestedItem')} (${q('id')} ${pk}, ${q('project_id')} INTEGER, ${q('metric')} VARCHAR(255), ${q('team')} VARCHAR(255) NULL, ${q('value')} INTEGER)`);
    for (const r of ROWS) {
        const marks = eng.name === 'postgres' ? '$1, $2, $3, $4' : '?, ?, ?, ?';
        await run(`INSERT INTO ${q('NestedItem')} (${q('project_id')}, ${q('metric')}, ${q('team')}, ${q('value')}) VALUES (${marks})`, [r.project_id, r.metric, r.team, r.value]);
    }
    return ctx;
}

const values = (rows) => rows.map((r) => Number(r.value)).sort((x, y) => x - y);
const expected = (match) => ROWS.filter(match).map((r) => r.value);

/** A small seeded generator, so a failing condition is the same on every run. */
function numbers(seed) {
    let a = seed;
    return (n) => { a = (a * 1103515245 + 12345) % 2147483648; return Math.floor((a / 2147483648) * n); };
}
// SQL's three-valued logic: null is "unknown".
const NOT = (x) => (x === null ? null : !x);
const AND = (xs) => (xs.includes(false) ? false : xs.includes(null) ? null : true);
const OR = (xs) => (xs.includes(true) ? true : xs.includes(null) ? null : false);

/** A random condition: its text, its values in order, and what it says about a row. */
function randomCondition(pick, depth) {
    if (depth === 0 || pick(5) === 0) {
        const n = 1 + pick(27), p = 1 + pick(3), m = ['a', 'b', 'R && D'][pick(3)], two = ['red', 'blue'].slice(0, 1 + pick(2));
        return [
            () => ({ text: 'r.value > $$', args: [n], is: (r) => r.value > n }),
            () => ({ text: 'r.project_id == $$', args: [p], is: (r) => r.project_id === p }),
            () => ({ text: `r.project_id != ${p}`, args: [], is: (r) => r.project_id !== p }),
            () => ({ text: `r.metric == '${m}'`, args: [], is: (r) => r.metric === m }),
            () => ({ text: 'r.team == null', args: [], is: (r) => r.team === null }),
            () => ({ text: '!r.team', args: [], is: (r) => r.team === null }),
            () => ({ text: 'r.team == $$', args: ['red'], is: (r) => (r.team === null ? null : r.team === 'red') }),
            () => ({ text: 'r.team.any($$)', args: [two], is: (r) => (r.team === null ? null : two.includes(r.team)) }),
            () => ({ text: '!r.team.any($$)', args: [two], is: (r) => (r.team === null ? null : !two.includes(r.team)) }),
            () => ({ text: 'r.metric.like($$)', args: ['R%'], is: (r) => r.metric.startsWith('R') }),
            () => ({ text: 'r.value + r.project_id <= $$', args: [n], is: (r) => r.value + r.project_id <= n }),
        ][pick(11)]();
    }
    const sides = Array.from({ length: 2 + pick(2) }, () => randomCondition(pick, depth - 1));
    const or = pick(2) === 1, not = pick(4) === 0;
    const is = (r) => { const all = sides.map((s) => s.is(r)); const v = or ? OR(all) : AND(all); return not ? NOT(v) : v; };
    return { text: `${not ? '!' : ''}(${sides.map((s) => s.text).join(or ? ' || ' : ' && ')})`, args: sides.flatMap((s) => s.args), is };
}

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    let ctx;
    const ready = async () => (ctx ||= await seeded(eng));
    const ask = async (query, ...args) => values(await (await ready()).NestedItem.where(query, ...args).toList());

    test(`[${eng.name}] groups nested three and four levels deep`, { skip }, async () => {
        assert.deepEqual(await ask((r) => r.value == $$ || (r.project_id == $$ && (r.metric == $$ || r.team == $$)), 27, 1, 'a', 'red'),
            expected((r) => r.value === 27 || (r.project_id === 1 && (r.metric === 'a' || r.team === 'red'))));
        assert.deepEqual(await ask((r) => r.value < $$ || (r.project_id == $$ && (r.metric == $$ || (r.team == null && (r.value > $$ || r.value == $$)))), 3, 2, 'a', 14, 13),
            expected((r) => r.value < 3 || (r.project_id === 2 && (r.metric === 'a' || (r.team === null && (r.value > 14 || r.value === 13))))));
    });

    test(`[${eng.name}] the sweep that 1.45 refused: due || overdue || (unsent && (no reason || !waiting) && old)`, { skip }, async () => {
        assert.deepEqual(await ask((r) => r.project_id == $$ && (r.value == $$ || r.value == $$ || (r.metric != $$ && (r.team == null || !r.team.any($$)) && r.value < $$)), 1, 2, 9, 'b', ['red'], 8),
            expected((r) => r.project_id === 1 && (r.value === 2 || r.value === 9 || (r.metric !== 'b' && (r.team === null || r.team !== 'red') && r.value < 8))));
    });

    test(`[${eng.name}] && binds tighter than ||, as in JavaScript`, { skip }, async () => {
        assert.deepEqual(await ask((r) => r.project_id == $$ && r.metric == $$ || r.value == $$, 1, 'a', 27), expected((r) => (r.project_id === 1 && r.metric === 'a') || r.value === 27));
        assert.deepEqual(await ask((r) => r.value == $$ || r.project_id == $$ && r.metric == $$, 27, 1, 'a'), expected((r) => r.value === 27 || (r.project_id === 1 && r.metric === 'a')));
    });

    test(`[${eng.name}] a negated comparison and a negated group`, { skip }, async () => {
        assert.deepEqual(await ask((r) => !(r.project_id == $$), 1), expected((r) => r.project_id !== 1));
        assert.deepEqual(await ask((r) => !(r.value > 3)), [1, 2, 3]);
        assert.deepEqual(await ask((r) => !(r.project_id == $$ || r.metric == $$), 1, 'a'), expected((r) => r.project_id !== 1 && r.metric !== 'a'));
        assert.deepEqual(await ask((r) => !(r.project_id == $$ && r.metric == $$), 1, 'a'), expected((r) => r.project_id !== 1 || r.metric !== 'a'));
        assert.deepEqual(await ask((r) => r.value < $$ && !(r.project_id == $$ || !(r.metric == $$)), 20, 1, 'a'), expected((r) => r.value < 20 && r.project_id !== 1 && r.metric === 'a'));
        assert.deepEqual(await ask('r => !!r.team'), expected((r) => r.team !== null));
        assert.deepEqual(await ask('r => !(!r.team)'), expected((r) => r.team !== null));
    });

    test(`[${eng.name}] .any() and .like() belong to the condition they are written in`, { skip }, async () => {
        assert.deepEqual(await ask((r) => !r.team || r.team.any($$), ['red']), expected((r) => r.team === null || r.team === 'red'));
        assert.deepEqual(await ask((r) => (r.metric == 'a' && r.project_id == $$) || r.metric.like($$) || !r.metric.any($$), 1, 'R%', ['a', 'R && D']), expected((r) => (r.metric === 'a' && r.project_id === 1) || r.metric !== 'a'));
    });

    test(`[${eng.name}] a value that holds an operator or a parenthesis is only a value`, { skip }, async () => {
        assert.deepEqual(await ask("r => r.metric == 'R && D'"), expected((r) => r.metric === 'R && D'));
        assert.deepEqual(await ask("r => (r.metric == 'R && D' && r.team == 'red') || r.metric == '(' || r.metric == 'a || b'"), expected((r) => r.metric === 'R && D' && r.team === 'red'));
    });

    test(`[${eng.name}] a condition that cannot be read is refused, never left out`, { skip }, async () => {
        const c = await ready();
        for (const query of ['r => r', 'r => r.value == 1 && other', 'r => !r.value == 1', 'r => r.value == 1 && (r.value == 2 || )']) {
            await assert.rejects(async () => c.NestedItem.where(query).toList(), /cannot read the condition/, query);
            await assert.rejects(async () => c.NestedItem.where('r => r.value > 0').and(query).executeDelete(), /cannot read the condition/, query);
        }
        assert.equal(await c.NestedItem.count(), ROWS.length);
        assert.equal(await c.NestedItem.where('r => true').count(), ROWS.length);
        assert.equal(await c.NestedItem.where('r => false').count(), 0);
        assert.equal(await c.NestedItem.where('r => r.value < 3 && !(false)').count(), 2);
    });

    test(`[${eng.name}] 150 random conditions, four levels deep, match what JavaScript says of each row`, { skip }, async () => {
        const c = await ready(), pick = numbers(46);
        for (let n = 0; n < 150; n++) {
            const one = randomCondition(pick, 4), two = randomCondition(pick, 2), three = randomCondition(pick, 2);
            const want = expected((r) => AND([one.is(r), two.is(r), three.is(r)]) === true);
            const query = () => c.NestedItem.where(`r => ${one.text}`, ...one.args).where(`r => ${two.text}`, ...two.args).and(`r => ${three.text}`, ...three.args);
            const said = `${one.text} / ${two.text} / ${three.text} with ${JSON.stringify([one.args, two.args, three.args])}`;
            assert.deepEqual(values(await query().toList()), want, said);
            assert.equal(await query().count(), want.length, said);
        }
    });

    test(`[${eng.name}] nested conditions in a join, an update, a delete and a subquery`, { skip }, async () => {
        const c = await ready();
        const deep = () => c.NestedItem.where((r) => r.project_id == $$ && (r.metric == $$ || (r.team == $$ && !(r.value > $$ || r.value == $$))), 2, 'b', 'red', 15, 1);
        const want = expected((r) => r.project_id === 2 && (r.metric === 'b' || (r.team === 'red' && !(r.value > 15 || r.value === 1))));
        const joined = await deep().join(c.NestedItem.where((s) => s.project_id == $$ || (s.metric == $$ && (s.team == null || s.team == $$)), 2, 'a', 'red'), (r) => r.id, (s) => s.id).pick({ value: (r) => r.value }).toList();
        assert.deepEqual(values(joined), want);
        assert.deepEqual(values(await c.NestedItem.where((r) => r.id.any($$), deep().select((r) => r.id)).toList()), want);
        assert.equal(await deep().executeUpdate({ team: 'moved' }), want.length);
        assert.deepEqual(values(await c.NestedItem.where((r) => r.team == $$, 'moved').toList()), want);
        assert.equal(await c.NestedItem.where((r) => r.team == $$ && (r.value == $$ || (r.value > $$ && (r.value < $$ || r.metric == $$))), 'moved', want[0], 1, 0, 'b').executeDelete(),
            want.filter((v) => v === want[0] || ROWS[v - 1].metric === 'b').length);
    });
}

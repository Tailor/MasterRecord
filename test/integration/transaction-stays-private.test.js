/**
 * An open transaction belongs to the code that opened it (1.49.0).
 *
 * PostgreSQL and MySQL contexts with the same settings share one engine, and it
 * sent every statement down the open transaction, whoever asked. So a read of
 * one request failed with "current transaction is aborted" when another
 * request's save failed, read rows that were never committed, and a raw write
 * was undone by somebody else's rollback.
 *
 * `beside(fn)` is another request: it starts outside the transaction and runs
 * while it is open. SQLite is left out: contexts of one class share its one
 * connection, and a connection has nothing beside its transaction.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';
const { default: context } = await import('../../context.js');
after(() => context.closeAll());

/** What StpRow's beforeSave does, set by a test. */
let duringSave = null;
class StpRow {
    id(db) { db.integer().primary().auto(); }
    label(db) { db.string().unique(); }
    async beforeSave() { if (duringSave) await duringSave(this); }
}

const ENGINES = [
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function open(eng) {
    duringSave = null;
    const Rows = class extends context { constructor() { super(); this.env(eng.target); this.dbset(StpRow); } };
    const made = [new Rows(), new Rows(), new Rows(), new Rows()];
    for (const x of made) await x._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = { mysql: 'INT AUTO_INCREMENT PRIMARY KEY', postgres: 'SERIAL PRIMARY KEY' }[eng.name];
    await made[0].query(`DROP TABLE IF EXISTS ${q('StpRow')}`);
    await made[0].query(`CREATE TABLE ${q('StpRow')} (${q('id')} ${pk}, ${q('label')} VARCHAR(50) UNIQUE)`);
    return made;
}

/** Work of another request: registered now, outside any transaction, and run when the returned function is called. */
function beside(fn) {
    let go;
    const done = new Promise((resolve) => { go = resolve; }).then(fn);
    done.catch(() => {});
    return () => { go(); return done; };
}
const labels = async (ctx) => (await ctx.StpRow.orderBy('x => x.label').asNoTracking().toList()).map((r) => r.label);
const save = async (ctx, label) => { const row = ctx.StpRow.new(); row.label = label; ctx.StpRow.add(row); await ctx.saveChanges(); };
const quietly = async (fn) => { const log = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = log; } };

for (const eng of ENGINES) {
    const opts = { skip: eng.target ? false : `set ${eng.envVar} to run`, timeout: 20000 };

    test(`[${eng.name}] a read beside a transaction sees only what was committed`, opts, async () => {
        const [a, b, c] = await open(eng);
        await a.StpRow.insert({ label: 'before' });
        const other = beside(async () => [await labels(b), await b.StpRow.count(), (await b.StpRow.orderByDescending('x => x.id').first()).label, b.connectionInTransaction]);
        await a.transaction(async () => {
            await a.StpRow.insert({ label: 'during' });
            assert.deepEqual(await other(), [['before'], 1, 'before', false]);
            assert.deepEqual(await labels(c), ['before', 'during'], 'called from inside, it joins');
        });
        assert.deepEqual(await labels(b), ['before', 'during']);
    });

    test(`[${eng.name}] a transaction that failed does not fail a read beside it`, opts, async () => quietly(async () => {
        const [a, b] = await open(eng);
        await a.StpRow.insert({ label: 'taken' });
        const other = beside(() => labels(b));
        await assert.rejects(a.transaction(async () => {
            await a.query(`INSERT INTO ${eng.name === 'mysql' ? '`StpRow` (`label`)' : '"StpRow" ("label")'} VALUES ('taken')`).catch(() => {});
            assert.deepEqual(await other(), ['taken']);
            throw new Error('stop');
        }), /stop/);
    }));

    test(`[${eng.name}] a raw write beside a transaction survives its rollback`, opts, async () => {
        const [a, b] = await open(eng);
        const raw = eng.name === 'mysql' ? 'INSERT INTO `StpRow` (`label`) VALUES (?)' : 'INSERT INTO "StpRow" ("label") VALUES ($1)';
        const other = beside(() => b.query(raw, ['mine']));
        await assert.rejects(a.transaction(async () => { await a.StpRow.insert({ label: 'undone' }); await other(); throw new Error('stop'); }), /stop/);
        assert.deepEqual(await labels(b), ['mine']);
    });

    test(`[${eng.name}] saveChanges() keeps its transaction to itself, also from its own context`, opts, async () => quietly(async () => {
        const [a, b, c] = await open(eng);
        await a.StpRow.insert([{ label: 'taken' }, { label: 'x' }]);
        const seen = [];
        const others = beside(async () => { seen.push(await labels(b), await labels(a)); });
        const x = await a.StpRow.where('r => r.label == $$', 'x').single();
        const row = a.StpRow.new(); row.label = 'one'; a.StpRow.add(row);
        x.label = 'taken';
        // The new row is in by the time the changed one is saved, and that one fails.
        duringSave = async (saved) => {
            if (saved.label !== 'taken') return;
            assert.equal(c.connectionInTransaction, true, 'a hook is inside the save');
            assert.deepEqual(await labels(c), ['one', 'taken', 'x'], 'and reads what the save wrote');
            await others();
        };
        await assert.rejects(a.saveChanges(), /unique|duplicate/i);
        assert.deepEqual(seen, [['taken', 'x'], ['taken', 'x']]);
        duringSave = null;
        assert.deepEqual(await labels(b), ['taken', 'x'], 'all of it was undone');
    }));

    test(`[${eng.name}] beginTransaction(): its own context is inside, another is not`, opts, async () => {
        const [a, b] = await open(eng);
        await a.beginTransaction();
        await save(a, 'mine');
        assert.deepEqual(await labels(a), ['mine']);
        assert.equal(await a.StpRow.where('x => x.label == $$', 'mine').executeUpdate({ label: 'still mine' }), 1);
        assert.equal(a.connectionInTransaction, true);
        assert.deepEqual(await labels(b), []);
        assert.equal(b.connectionInTransaction, false);
        await a.rollback();
        assert.deepEqual(await labels(a), []);
    });

    test(`[${eng.name}] work that outlives its transaction is not put in the next one`, opts, async () => {
        const [a, b, c] = await open(eng);
        let late, go;
        const later = new Promise((resolve) => { go = resolve; });
        await a.transaction(async () => { late = later.then(() => labels(c)); });
        await b.transaction(async () => {
            await b.StpRow.insert({ label: 'uncommitted' });
            go();
            assert.deepEqual(await late, []);
        });
    });

    test(`[${eng.name}] many requests make the same row at once: one wins, every reader is answered`, opts, async () => quietly(async () => {
        const made = await open(eng);
        for (let round = 0; round < 25; round++) {
            const label = `r${round}`;
            const answers = await Promise.all(made.map(async (ctx) => {
                try { await ctx.StpRow.insert({ label }); } catch (error) { if (!/unique|duplicate/i.test(error.message)) throw error; }
                return (await ctx.StpRow.where('x => x.label == $$', label).first())?.label;
            }));
            assert.deepEqual(answers, made.map(() => label));
        }
        assert.equal(await made[0].StpRow.count(), 25);
    }));
}

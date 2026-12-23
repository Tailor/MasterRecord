/**
 * Two callers share one context, and one of them has a transaction open.
 *
 * What the other caller saved went into that transaction, under a savepoint of
 * its own: a commit in the middle of the save failed it with "no such
 * savepoint", and a rollback took its rows along although it was told `true`.
 *
 * `beside(fn)` is the other caller: it is registered outside the transaction
 * and runs when the returned function is called, while the transaction is open.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';
const { default: context } = await import('../../context.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-save-beside-'));
after(async () => { await context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });
const sqlite = (name) => ({ name: 'sqlite', target: { type: 'better-sqlite3', connection: path.join(root, `${name}.sqlite`) } });

/** What SbtRow's beforeSave does, set by a test. */
let duringSave = null;
class SbtRow {
    id(db) { db.integer().primary().auto(); }
    label(db) { db.string().unique(); }
    async beforeSave() { if (duringSave) await duringSave(this); }
}
class SbtKid {
    id(db) { db.integer().primary().auto(); }
    Row(db) { db.belongsTo('SbtRow', 'row_id'); }
}

const ENGINES = [
    sqlite('here'),
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function open(eng) {
    duringSave = null;
    const Rows = class extends context { constructor() { super(); this.env(eng.target); this.dbset(SbtRow); this.dbset(SbtKid); } };
    const ctx = new Rows();
    await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = { sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT', mysql: 'INT AUTO_INCREMENT PRIMARY KEY', postgres: 'SERIAL PRIMARY KEY' }[eng.name];
    await ctx.query(`DROP TABLE IF EXISTS ${q('SbtRow')}`);
    await ctx.query(`CREATE TABLE ${q('SbtRow')} (${q('id')} ${pk}, ${q('label')} VARCHAR(50) UNIQUE)`);
    await ctx.query(`DROP TABLE IF EXISTS ${q('SbtKid')}`);
    await ctx.query(`CREATE TABLE ${q('SbtKid')} (${q('id')} ${pk}, ${q('row_id')} INTEGER)`);
    return { ctx, Rows };
}

/** A promise and the function that keeps it. */
function signal() {
    let done;
    const promise = new Promise((resolve) => { done = resolve; });
    return { promise, done };
}
/** Work of another caller: registered now, outside any transaction, and run when the returned function is called. */
function beside(fn) {
    const start = signal();
    const work = start.promise.then(fn);
    work.catch(() => {});
    return () => { start.done(); return work; };
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const labels = async (ctx) => (await ctx.SbtRow.orderBy('x => x.label').asNoTracking().toList()).map((r) => r.label);
const add = (ctx, label) => { const row = ctx.SbtRow.new(); row.label = label; return row; };
const save = async (ctx, label) => { const row = add(ctx, label); await ctx.saveChanges(); return row; };
const quietly = async (fn) => { const log = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = log; } };

/** A transaction that ends in a rollback. */
const undone = (ctx, fn) => assert.rejects(ctx.transaction(async () => { await fn(); throw new Error('undo'); }), /undo/);

for (const eng of ENGINES) {
    const opts = { skip: eng.target ? false : `set ${eng.envVar} to run`, timeout: 20000 };

    // ---- another caller of the same context ----

    test(`[${eng.name}] a commit while another caller saves on the same context does not fail that save`, opts, async () => {
        const { ctx } = await open(eng);
        const saving = signal(), committed = signal();
        // B's save stops between its statements until A has committed, or until it is clear that A waits for it.
        duringSave = async (row) => { if (row.label === 'b') { saving.done(); await Promise.race([committed.promise, delay(100)]); } };
        const b = beside(() => save(ctx, 'b'));
        let other;
        await ctx.transaction(async () => {
            await save(ctx, 'a');
            other = b();
            await Promise.race([saving.promise, delay(50)]);
        });
        committed.done();
        const row = await other;
        assert.equal(row.__state, 'track', 'b is a saved row');
        await save(ctx, 'later');
        assert.deepEqual(await labels(ctx), ['a', 'b', 'later']);
    });

    test(`[${eng.name}] a rollback does not take what another caller saves on the same context`, opts, async () => {
        const { ctx } = await open(eng);
        const order = [];
        const b = beside(async () => { const saved = await save(ctx, 'b'); order.push('b'); return saved; });
        let other;
        await undone(ctx, async () => {
            await save(ctx, 'a1');
            other = b();
            await delay(30);
            await save(ctx, 'a2');      // b's row is pending now, and stays out of this
            order.push('a');
        });
        assert.ok((await other).id > 0);
        assert.deepEqual(order, ['a', 'b'], 'b waited for the transaction');
        assert.deepEqual(await labels(ctx), ['b']);
    });

    test(`[${eng.name}] nor what another caller added and saves later: new, changed and deleted rows`, opts, async () => {
        const { ctx } = await open(eng);
        await ctx.SbtRow.insert([{ label: 'change' }, { label: 'delete' }]);
        const [change, remove] = await ctx.SbtRow.orderBy('x => x.id').toList();
        const b = beside(async () => { add(ctx, 'b'); change.label = 'changed'; ctx.SbtRow.remove(remove); });
        await undone(ctx, async () => { await b(); await save(ctx, 'a'); });
        await ctx.saveChanges();
        assert.deepEqual(await labels(ctx), ['b', 'changed']);
    });

    test(`[${eng.name}] a bad row of another caller does not fail the transaction`, opts, async () => quietly(async () => {
        const { ctx } = await open(eng);
        await ctx.SbtRow.insert({ label: 'taken' });
        const b = beside(() => save(ctx, 'taken'));
        let other;
        await ctx.transaction(async () => { other = b(); await delay(5); await save(ctx, 'a'); });
        await assert.rejects(other, /unique|duplicate/i);
        assert.deepEqual(await labels(ctx), ['a', 'taken']);
    }));

    test(`[${eng.name}] a row that both change is written by the transaction`, opts, async () => {
        const { ctx } = await open(eng);
        const row = await save(ctx, 'start');
        const b = beside(async () => { row.label = 'b'; });
        await ctx.transaction(async () => {
            await b();
            row.label = 'a';
            await ctx.saveChanges();
            assert.deepEqual(await labels(ctx), ['a']);
        });
    });

    test(`[${eng.name}] another caller's transaction() waits its turn, and inTransaction speaks for the caller`, opts, async () => {
        const { ctx } = await open(eng);
        const order = [];
        const b = beside(async () => {
            assert.equal(ctx.inTransaction, false, 'the open transaction is not b\'s');
            await assert.rejects(ctx.commit(), /no open transaction/);
            await assert.rejects(ctx.createSavepoint('x'), /requires an open transaction/);
            const work = async () => { order.push('b'); assert.equal(ctx.inTransaction, true); await save(ctx, 'b1'); await save(ctx, 'b2'); };
            await (ctx.inTransaction ? work() : ctx.transaction(work));
        });
        let other;
        await undone(ctx, async () => { other = b(); await save(ctx, 'a'); await delay(20); assert.equal(ctx.inTransaction, true); order.push('a'); });
        await other;
        assert.deepEqual(order, ['a', 'b']);
        assert.deepEqual(await labels(ctx), ['b1', 'b2']);
        assert.equal(ctx.inTransaction, false);
    });

    test(`[${eng.name}] another caller's insert(), executeUpdate(), bulkUpdate() and bulkDelete() wait too`, opts, async () => {
        const { ctx } = await open(eng);
        const rows = await ctx.SbtRow.insert([{ label: 'one' }, { label: 'two' }, { label: 'three' }]);
        const calls = [
            () => ctx.SbtRow.insert({ label: 'inserted' }),
            () => ctx.SbtRow.where('x => x.id == $$', rows[0].id).executeUpdate({ label: 'updated' }),
            () => ctx.bulkUpdate('SbtRow', [{ id: rows[1].id, label: 'bulk' }]),
            () => ctx.bulkDelete('SbtRow', [rows[2].id]),
        ].map(beside);
        let others;
        await undone(ctx, async () => { others = calls.map((call) => call()); await delay(20); await save(ctx, 'a'); });
        await Promise.all(others);
        assert.deepEqual(await labels(ctx), ['bulk', 'inserted', 'updated']);
    });

    test(`[${eng.name}] the same when the transaction is another context's and the shared one joined it`, opts, async () => {
        const { ctx: a, Rows } = await open(eng);
        const shared = new Rows();
        await shared._ensureReady();
        const b = beside(() => save(shared, 'b'));
        let other;
        await undone(a, async () => { other = b(); await delay(5); await save(shared, 'a'); });
        await other;
        assert.deepEqual(await labels(a), ['b']);
    });

    test(`[${eng.name}] the first save of a context that is still connecting waits for an open transaction`, opts, async () => {
        const { Rows } = await open(eng);
        await context.closeAll();
        const a = new Rows(), b = new Rows();       // both wait for the one new connection
        await Promise.all([undone(a, async () => { await save(a, 'a'); await delay(30); }), save(b, 'b')]);
        assert.deepEqual(await labels(a), ['b']);
    });

    test(`[${eng.name}] many callers of one context, half of them with transactions that fail`, opts, async () => {
        const { ctx } = await open(eng);
        const kept = [];
        await Promise.all(Array.from({ length: 24 }, async (_, i) => {
            await delay(i % 5);
            const label = `row-${String(i).padStart(2, '0')}`;
            if (i % 4 === 0) return undone(ctx, async () => { await save(ctx, label); await delay(1); await save(ctx, `${label}-more`); });
            kept.push(label);
            if (i % 4 === 1) return ctx.transaction(async () => { await delay(1); await save(ctx, label); });
            assert.ok((await save(ctx, label)).id > 0);
        }));
        assert.deepEqual(await labels(ctx), kept.sort());
        assert.equal(ctx.hasChanges(), false);
    });

    // ---- the caller whose transaction it is ----

    test(`[${eng.name}] what fn calls is in its transaction, also later, nested and through another context`, opts, async () => {
        const { ctx, Rows } = await open(eng);
        const other = new Rows();
        await other._ensureReady();
        const all = async () => {
            await save(ctx, '1 direct');
            await delay(2);
            await save(ctx, '2 after a timer');
            await other.transaction(async () => {
                await save(other, '3 another context');
                await save(ctx, '4 inside its transaction');
            });
            duringSave = async (row) => { if (row.label === '5 with a hook') { duringSave = null; await ctx.SbtRow.insert({ label: '6 from the hook' }); } };
            await save(ctx, '5 with a hook');
            await Promise.all(['7', '8', '9'].map(async (label) => { await delay(1); await save(ctx, `${label} together`); }));
            await assert.rejects(ctx.transaction(async () => {}), /already open/);
        };
        await undone(ctx, all);
        assert.deepEqual(await labels(ctx), []);
        await ctx.transaction(all);
        assert.deepEqual((await labels(ctx)).map((l) => l[0]).join(''), '123456789');
    });

    test(`[${eng.name}] work it started that runs after it ended writes a row another caller left pending`, opts, async () => {
        const { ctx } = await open(eng);
        let row, later;
        const b = beside(async () => { row = add(ctx, 'b'); });
        await ctx.transaction(async () => {
            await b();
            later = delay(40).then(async () => { row.label = 'late'; await ctx.saveChanges(); return labels(ctx); });
        });
        assert.deepEqual(await later, ['late']);
    });

    test(`[${eng.name}] rows that were pending before transaction() are part of it`, opts, async () => {
        const { ctx } = await open(eng);
        add(ctx, 'before');
        await undone(ctx, async () => { await ctx.saveChanges(); assert.deepEqual(await labels(ctx), ['before']); });
        assert.deepEqual(await labels(ctx), []);
    });

    test(`[${eng.name}] a failed save in it leaves the parent that another caller added pending`, opts, async () => quietly(async () => {
        const { ctx } = await open(eng);
        await ctx.SbtRow.insert({ label: 'taken' });
        let parent;
        const b = beside(async () => { parent = add(ctx, 'parent'); });
        await ctx.transaction(async () => {
            await b();
            const kid = ctx.SbtKid.new(); kid.Row = parent;      // brings the parent along
            const bad = add(ctx, 'taken');
            await assert.rejects(ctx.saveChanges(), /unique|duplicate/i);
            ctx.entry(bad).detach(); ctx.entry(kid).detach();
        });
        assert.equal(ctx.hasChanges(), true);
        ctx.entry(parent).detach();
    }));

    test(`[${eng.name}] a save whose hook writes through a context on another database does not hang`, opts, async () => {
        const { ctx } = await open(eng);
        const { ctx: elsewhere } = await open(sqlite('elsewhere'));
        duringSave = async (row) => { if (row.label === 'here') { duringSave = null; await save(elsewhere, 'there'); } };
        await ctx.transaction(() => elsewhere.transaction(() => save(ctx, 'here')));
        assert.deepEqual([await labels(ctx), await labels(elsewhere)], [['here'], ['there']]);
    });

    test(`[${eng.name}] closing the context inside its transaction still ends it`, opts, async () => {
        const { ctx, Rows } = await open(eng);
        const second = new Rows();
        await second._ensureReady();
        await second.transaction(async () => { await save(second, 'a'); await second.close(); });
        await save(ctx, 'b');
        assert.deepEqual(await labels(ctx), ['a', 'b']);
    });

    // ---- beginTransaction(): everything done with the context is in it ----

    test(`[${eng.name}] commit() waits for a save that is still running, and saves take turns`, opts, async () => {
        const { ctx } = await open(eng);
        const saving = signal();
        duringSave = async (row) => { if (row.label === 'b') { saving.done(); await delay(20); } };
        const b = beside(() => save(ctx, 'b'));
        await ctx.beginTransaction();
        await save(ctx, 'a');
        const other = b();
        await saving.promise;
        const more = save(ctx, 'c');
        await ctx.commit();
        await Promise.all([other, more]);
        assert.equal(ctx.inTransaction, false);
        await ctx.beginTransaction();
        await save(ctx, 'undone');
        await ctx.rollback();
        assert.deepEqual(await labels(ctx), ['a', 'b', 'c']);
    });

    test(`[${eng.name}] a listener of the save may commit()`, opts, async () => {
        const { ctx } = await open(eng);
        ctx.on('savedChanges', async () => { if (ctx.inTransaction) await ctx.commit(); });
        await ctx.beginTransaction();
        await save(ctx, 'a');
        assert.equal(ctx.inTransaction, false);
        assert.deepEqual(await labels(ctx), ['a']);
    });

    test(`[${eng.name}] beginTransaction() of a second context inside transaction(fn): the first still saves in between`, opts, async () => {
        const { ctx, Rows } = await open(eng);
        const second = new Rows();
        await second._ensureReady();
        await ctx.transaction(async () => {
            await second.beginTransaction();
            await save(second, 'second');
            await save(ctx, 'first');
            await second.rollback();
            await save(ctx, 'after');
        });
        assert.deepEqual(await labels(ctx), ['after']);
    });
}

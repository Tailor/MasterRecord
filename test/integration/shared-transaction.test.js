/**
 * Contexts that share a connection share its transaction (1.45.0), and
 * ctx.database.now().
 *
 * Before, a write of context B awaited inside A.transaction(fn) waited for A's
 * transaction to end while A waited for B: a hang with no error. Now B joins.
 * Every test has a timeout, so a hang is a failure. SQLite always runs; MySQL
 * and PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';
const { default: context } = await import('../../context.js');
after(() => context.closeAll());

class StOrder { id(db) { db.integer().primary().auto(); } label(db) { db.string(); } }
class StAudit { id(db) { db.integer().primary().auto(); } label(db) { db.string().unique(); } }

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-shared-tx-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'shared.sqlite') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function open(eng) {
    const Orders = class extends context { constructor() { super(); this.env(eng.target); this.dbset(StOrder); } };
    const Audits = class extends context { constructor() { super(); this.env(eng.target); this.dbset(StAudit); } };
    const a = new Orders(), b = new Audits(), c = new Audits();
    for (const x of [a, b, c]) await x._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = { sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT', mysql: 'INT AUTO_INCREMENT PRIMARY KEY', postgres: 'SERIAL PRIMARY KEY' }[eng.name];
    for (const t of ['StOrder', 'StAudit']) {
        await a.query(`DROP TABLE IF EXISTS ${q(t)}`);
        await a.query(`CREATE TABLE ${q(t)} (${q('id')} ${pk}, ${q('label')} VARCHAR(50)${t === 'StAudit' ? ' UNIQUE' : ''})`);
    }
    const labels = async () => (await b.StAudit.orderBy('x => x.label').asNoTracking().toList()).map((r) => r.label);
    return { a, b, c, labels };
}
const add = async (ctx, label) => { const row = ctx.StAudit.new(); row.label = label; ctx.StAudit.add(row); await ctx.saveChanges(); return row; };

for (const eng of ENGINES) {
    const opts = { skip: eng.target ? false : `set ${eng.envVar} to run`, timeout: 15000 };

    test(`[${eng.name}] every write of another context joins, and commits with the transaction`, opts, async () => {
        const { a, b, labels } = await open(eng);
        assert.equal(a._SQLEngine, b._SQLEngine, 'the two contexts share a connection');
        await a.transaction(async () => {
            await a.StOrder.insert({ label: 'o' });
            await b.StAudit.insert({ label: 'insert' });
            await b.StAudit.insert([{ label: 'many1' }, { label: 'many2' }]);
            await add(b, 'saved');
            await b.StAudit.upsert({ id: 50, label: 'upsert' }, { on: ['id'] });
            assert.equal(await b.StAudit.where('x => x.label == $$', 'insert').executeUpdate({ label: 'updated' }), 1);
            assert.equal(await b.StAudit.where('x => x.label == $$', 'many1').executeDelete(), 1);
            assert.equal(b.inTransaction, false, 'b did not open it');
        });
        assert.deepEqual(await labels(), ['many2', 'saved', 'updated', 'upsert']);
        assert.equal(a.connectionInTransaction, false);
    });

    test(`[${eng.name}] a rollback undoes what the other context wrote`, opts, async () => {
        const { a, b, labels } = await open(eng);
        await assert.rejects(a.transaction(async () => {
            await b.StAudit.insert({ label: 'gone' });
            await add(b, 'gone too');
            await b.transaction(async () => { await b.StAudit.insert({ label: 'and this' }); });
            throw new Error('stop');
        }), /stop/);
        assert.deepEqual(await labels(), []);
        await b.StAudit.insert({ label: 'after' });
        assert.deepEqual(await labels(), ['after'], 'the connection is usable');
    });

    test(`[${eng.name}] a joined write that fails is undone alone`, opts, async () => {
        const { a, b, labels } = await open(eng);
        await b.StAudit.insert({ label: 'taken' });
        await a.transaction(async () => {
            await a.StOrder.insert({ label: 'kept' });
            await assert.rejects(b.StAudit.insert({ label: 'taken' }));
            await assert.rejects(b.transaction(async () => { await b.StAudit.insert({ label: 'inner' }); throw new Error('inner stop'); }), /inner stop/);
            await b.StAudit.insert({ label: 'later' });
        });
        assert.deepEqual(await labels(), ['later', 'taken']);
        assert.equal(await a.StOrder.count(), 1);
    });

    test(`[${eng.name}] a nested transaction of another context is a savepoint, at any depth`, opts, async () => {
        const { a, b, c, labels } = await open(eng);
        await a.transaction(async () => {
            await b.transaction(async () => {
                assert.equal(b.inTransaction, true);
                await b.StAudit.insert({ label: 'b1' });
                await c.StAudit.insert({ label: 'c1' });
                await assert.rejects(c.transaction(async () => { await add(c, 'c2'); await b.StAudit.insert({ label: 'b-in-c' }); throw new Error('no'); }), /no/);
                await b.createSavepoint('here');
                await b.StAudit.insert({ label: 'b2' });
                await b.rollbackToSavepoint('here');
            });
            assert.equal(b.inTransaction, false);
            await c.beginTransaction();
            await c.StAudit.insert({ label: 'c3' });
            await c.rollback();
        });
        assert.deepEqual(await labels(), ['b1', 'c1']);
    });

    test(`[${eng.name}] joined work started together runs one at a time, and the commit waits for it`, opts, async () => {
        const { a, b, c, labels } = await open(eng);
        await a.transaction(async () => {
            await Promise.all([
                b.transaction(async () => { await b.StAudit.insert({ label: 'p1' }); await delay(15); await b.StAudit.insert({ label: 'p2' }); }),
                assert.rejects(c.transaction(async () => { await c.StAudit.insert({ label: 'x' }); await delay(5); throw new Error('undo x'); }), /undo x/),
            ]);
            add(b, 'not awaited');
        });
        assert.deepEqual(await labels(), ['not awaited', 'p1', 'p2']);
    });

    test(`[${eng.name}] code outside the transaction waits for it and is not part of it`, opts, async () => {
        const { a, b, labels } = await open(eng);
        let opened; const isOpen = new Promise((r) => { opened = r; });
        let finish; const mayFinish = new Promise((r) => { finish = r; });
        const order = [];
        const tx = a.transaction(async () => { opened(); await mayFinish; order.push('transaction'); throw new Error('rolled back'); }).catch(() => {});
        await isOpen;
        const outside = b.StAudit.insert({ label: 'mine' }).then(() => order.push('outside'));
        await delay(30);
        assert.deepEqual(order, []);
        finish();
        await Promise.all([tx, outside]);
        assert.deepEqual(order, ['transaction', 'outside']);
        assert.deepEqual(await labels(), ['mine'], 'the rollback did not take it');
    });

    test(`[${eng.name}] work a transaction started that runs after it ended stands alone`, opts, async () => {
        const { a, b, labels } = await open(eng);
        let later;
        await assert.rejects(a.transaction(async () => { later = delay(60).then(() => b.StAudit.insert({ label: 'late' })); throw new Error('stop'); }), /stop/);
        await later;
        assert.deepEqual(await labels(), ['late']);
    });

    test(`[${eng.name}] a joined save whose listener writes through a third context does not hang`, opts, async () => {
        const { a, b, c, labels } = await open(eng);
        b.on('savingChanges', async () => { await add(c, 'listener'); });
        await a.transaction(async () => { await add(b, 'main'); });
        assert.deepEqual(await labels(), ['listener', 'main']);
    });

    test(`[${eng.name}] a joined transaction cannot change the isolation`, opts, async () => {
        const { a, b } = await open(eng);
        await a.transaction(async () => {
            if (eng.name === 'sqlite') assert.equal(await b.transaction(async () => 1, { isolation: 'serializable', lock: 'immediate' }), 1);
            else await assert.rejects(b.transaction(async () => 1, { isolation: 'serializable' }), /its isolation is set when it begins/);
        });
        await a.transaction(async () => { assert.equal(await b.transaction(async () => 2, { isolation: 'serializable' }), 2); }, { isolation: 'serializable' });
    });

    test(`[${eng.name}] database.now() is the server's clock in milliseconds, and moves inside a transaction`, opts, async () => {
        const { a, b } = await open(eng);
        const before = Date.now(), now = await a.database.now(), afterwards = Date.now();
        assert.equal(Number.isInteger(now), true);
        assert.ok(now >= before - 5 && now <= afterwards + 5, `${before} <= ${now} <= ${afterwards}`);   // the server is on this host
        await a.transaction(async () => {
            const first = await a.database.now();
            await delay(40);
            assert.ok(await b.database.now() - first >= 30);
        });
    });
}

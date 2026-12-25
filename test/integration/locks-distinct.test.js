/**
 * forUpdate() row locks and COUNT(DISTINCT), on every engine.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js). The test that holds a lock
 * from a second connection runs on PostgreSQL only.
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

class LkJob {
    id(db) { db.integer().primary().auto(); }
    state(db) { db.string(); }
    user_ref(db) { db.string().nullable(); }
    team(db) { db.string(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-locks-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

// Jobs 1-4: ready/ready/ready/done; people: ann twice, bob, nobody.
async function seeded(eng) {
    const master = `locks_${eng.name}`;
    const ctxName = `LockCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(LkJob); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    await run(`DROP TABLE IF EXISTS ${q('LkJob')}`);
    await run(`CREATE TABLE ${q('LkJob')} (${q('id')} ${pk}, ${q('state')} VARCHAR(20), ${q('user_ref')} VARCHAR(20) NULL, ${q('team')} VARCHAR(20))`);
    for (const [state, user, team] of [['ready', 'ann', 'a'], ['ready', 'ann', 'a'], ['ready', 'bob', 'a'], ['done', null, 'b']]) {
        await run(`INSERT INTO ${q('LkJob')} (${q('state')}, ${q('user_ref')}, ${q('team')}) VALUES ('${state}', ${user ? `'${user}'` : 'NULL'}, '${team}')`);
    }
    return ctx;
}

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    let ctx;
    const ready = async () => (ctx ||= await seeded(eng));

    test(`[${eng.name}] countDistinct() and ['countDistinct', col] in aggregate()`, { skip }, async () => {
        const c = await ready();
        assert.equal(await c.LkJob.countDistinct('user_ref'), 2);
        assert.equal(await c.LkJob.where('j => j.state == $$', 'ready').countDistinct('team'), 1);
        assert.equal(await c.LkJob.countDistinct((j) => j.user_ref), 2, 'a lambda names the column too');
        assert.equal(await c.LkJob.where('j => j.state == $$', 'ready').sum('j => j.id'), 6);
        assert.deepEqual([await c.LkJob.min((j) => j.id), await c.LkJob.max((j) => j.id), await c.LkJob.avg((j) => j.id)], [1, 4, 2.5]);
        assert.equal(await c.LkJob.sumLength((j) => j.user_ref), 9);
        assert.equal(Number(await c.LkJob.sum((j) => j.id + 1)), 14, 'a value worked out from the row');
        await assert.rejects(async () => c.LkJob.sum('j => j.id.toFixed()'), /toFixed|names one column/);
        await assert.rejects(() => c.LkJob.countDistinct((j) => j.nope), /'nope' is not a column of LkJob/);
        const groups = await c.LkJob.groupBy('j => j.team')
            .aggregate({ people: ['countDistinct', 'j => j.user_ref'], n: 'count' }, { orderBy: [['team', 'asc']], having: { n: ['>=', 1] } });
        assert.deepEqual(groups.map((g) => [g.team, Number(g.people), Number(g.n)]), [['a', 2, 3], ['b', 0, 1]]);
        const busy = await c.LkJob.groupBy('j => j.team').aggregate({ people: ['countDistinct', 'j => j.user_ref'] }, { having: { people: ['>', 1] } });
        assert.deepEqual(busy.map((g) => g.team), ['a']);
    });

    test(`[${eng.name}] forUpdate() inside a transaction reads and saves`, { skip }, async () => {
        const c = await ready();
        await c.transaction(async () => {
            const job = await c.LkJob.where('j => j.state == $$', 'ready').orderBy('j => j.id').forUpdate({ skipLocked: true }).single();
            assert.equal(job.id, 1);
            job.state = 'running';
            await c.saveChanges();
        });
        assert.equal((await c.LkJob.findById(1)).state, 'running');
        const list = await c.LkJob.where('j => j.state == $$', 'ready').forUpdate().toList();
        assert.deepEqual(list.map((j) => j.id).sort(), [2, 3]);
        assert.throws(() => c.LkJob.forUpdate({ skipLocked: true, noWait: true }), /not both/);
    });

    test(`[${eng.name}] conditional aggregates: when: { column: value | list | null }`, { skip }, async () => {
        const c = await ready();
        const rows = await c.LkJob.groupBy('j => j.team').aggregate({
            ready: ['count', null, { when: { state: 'ready' } }],
            open: ['count', null, { when: { state: ['ready', 'running'] } }],
            nobody: ['count', null, { when: { user_ref: null } }],
            annJobs: ['count', 'j => j.id', { when: { user_ref: 'ann', team: 'a' } }],
            readyPeople: ['countDistinct', 'j => j.user_ref', { when: { state: 'ready' } }],
            maxReady: ['max', 'j => j.id', { when: { state: 'ready' } }],
        }, { orderBy: [['team', 'asc']], having: { open: ['>=', 0] } });
        const shape = rows.map((r) => [r.team, Number(r.ready), Number(r.open), Number(r.nobody), Number(r.annJobs), Number(r.readyPeople), r.maxReady === null ? null : Number(r.maxReady)]);
        // team a: jobs 1..3 (state may be running for job 1 after the transaction test), team b: job 4 done
        const a = shape[0];
        assert.equal(a[0], 'a');
        assert.equal(a[2], 3);                 // ready or running
        assert.equal(a[3], 0);
        assert.equal(a[4], 2);                 // ann's two jobs
        assert.deepEqual(shape[1], ['b', 0, 0, 1, 0, 0, null]);
        // a conditional aggregate in having, with parameters before and after the WHERE
        const teams = await c.LkJob.where('j => j.id > $$', 0).groupBy('j => j.team')
            .aggregate({ annJobs: ['count', null, { when: { user_ref: 'ann' } }] }, { having: { annJobs: ['>', 1] } });
        assert.deepEqual(teams.map((t) => t.team), ['a']);
        await assert.rejects(() => c.LkJob.groupBy('j => j.team').aggregate({ x: ['count', null, { when: {} }] }), /when: needs a condition such as .*, or an object of/);
        await assert.rejects(() => c.LkJob.groupBy('j => j.team').aggregate({ x: ['count', null, { when: { nope: 1 } }] }), /'nope' is not a column/);
    });

    if (eng.name === 'postgres') {
        test('[postgres] a row another connection holds is skipped, or refused with noWait', { skip }, async () => {
            const c = await ready();
            const { default: pg } = await import('pg');
            const other = new pg.Client({ connectionString: process.env.MR_TEST_PG_URL });
            await other.connect();
            try {
                await other.query('BEGIN');
                await other.query('SELECT 1 FROM "LkJob" WHERE "id" = 2 FOR UPDATE');
                const free = await c.LkJob.where('j => j.state == $$', 'ready').orderBy('j => j.id').forUpdate({ skipLocked: true }).toList();
                assert.deepEqual(free.map((j) => j.id), [3]);
                await assert.rejects(() => c.LkJob.where('j => j.id == $$', 2).forUpdate({ noWait: true }).toList(), /could not obtain lock/);
                // FOR NO KEY UPDATE conflicts with the other connection's FOR UPDATE too
                await assert.rejects(() => c.LkJob.where('j => j.id == $$', 2).forUpdate({ noKey: true, noWait: true }).toList(), /could not obtain lock/);
                assert.deepEqual((await c.LkJob.where('j => j.id == $$', 3).forUpdate({ noKey: true, noWait: true }).toList()).map((j) => j.id), [3]);
                // without forUpdate the row is still readable
                assert.equal((await c.LkJob.where('j => j.id == $$', 2).toList()).length, 1);
            } finally {
                await other.query('ROLLBACK').catch(() => {});
                await other.end();
            }
        });
    }
}

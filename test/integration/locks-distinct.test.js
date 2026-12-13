/**
 * forUpdate() row locks and COUNT(DISTINCT), on every engine.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js). The test that holds a lock
 * from a second connection runs on PostgreSQL only.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: context } = await import('../../context.js');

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
                // without forUpdate the row is still readable
                assert.equal((await c.LkJob.where('j => j.id == $$', 2).toList()).length, 1);
            } finally {
                await other.query('ROLLBACK').catch(() => {});
                await other.end();
            }
        });
    }
}

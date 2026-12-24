/**
 * A context that closes with a beginTransaction() nobody finished takes it back (1.62.0), as EF's Dispose does.
 * Before, it stayed open on the shared connection and every later write waited for it.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: masterrecord } = await import('../../MasterRecord.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-close-tx-'));
process.env.master = process.env.master || 'testing';
after(async () => { await masterrecord.context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

class CtNote {
    id(db) { db.integer().primary(); }
    body(db) { db.string(); }
}
const own = (target) => target && { ...target, database: `mr_close_${process.pid}` };
const ENGINES = [
    { name: 'sqlite', envVar: '', target: { type: 'sqlite', connection: path.join(root, 'close.sqlite3') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: own(mysqlTarget()) },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: own(postgresTarget()) },
];

for (const eng of ENGINES) {
    test(`${eng.name}: closing with an open transaction takes it back`, { skip: eng.target ? false : `set ${eng.envVar} to run`, timeout: 20000 }, async () => {
        class closeContext extends masterrecord.context { constructor() { super(); this.env(eng.target); this.dbset(CtNote); } }
        const ctx = new closeContext();
        await ctx.database.ensureCreated();
        try {
            await ctx.CtNote.insert({ id: 1, body: 'saved' });
            const bodies = () => ctx.CtNote.orderBy((n) => n.id).pluck('body');
            const write = (context, id, body) => context.CtNote.where((n) => n.id == $$, id).executeUpdate({ body });

            const left = new closeContext();
            await left.beginTransaction();
            await write(left, 1, 'never committed');
            await left.close();
            assert.deepEqual(await bodies(), ['saved']);
            assert.equal(await write(ctx, 1, 'the next write'), 1, 'it does not wait for the one that was left');

            // One that has ended, and one of transaction(fn), which ends itself: close() leaves both alone.
            const done = new closeContext();
            await done.beginTransaction();
            await done.CtNote.insert({ id: 2, body: 'committed' });
            await done.commit();
            await done.close();
            const early = new closeContext();
            await early.transaction(async () => {
                await early.CtNote.insert({ id: 3, body: 'closed inside' });
                await early.close();
            });
            assert.deepEqual(await bodies(), ['the next write', 'committed', 'closed inside']);
        } finally {
            if (eng.name !== 'sqlite') await ctx.database.ensureDeleted();
        }
    });
}

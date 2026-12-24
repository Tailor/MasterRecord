/**
 * database.lockTable() on SQLite waits for the write lock, as its guide says.
 *
 * Before, it asked whether the tables exist first. That is a read, and SQLite
 * calls no busy handler for a transaction that has read and then asks for the
 * write lock: another process got SQLITE_BUSY after 0 ms, whatever the
 * connection's `timeout`. In both journal modes.
 *
 * The other writer is a process of its own: better-sqlite3 waits inside the
 * call, so nothing in this process could let the lock go meanwhile.
 *
 * SQLite only. PostgreSQL's LOCK TABLE and MySQL's refusal are in
 * introspection-locks.test.js.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());
process.env.master = process.env.master || 'test';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-locktable-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

class LtDoc {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string().nullable(); }
}
class LtNote {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string().nullable(); }
}

let files = 0;
/** A new database file in this journal mode, and a context on it that waits up to `timeout` ms for a lock. */
async function fresh(journal, timeout) {
    const file = path.join(root, `lt-${++files}.sqlite`);
    const db = new Database(file);
    assert.equal(db.pragma(`journal_mode = ${journal}`, { simple: true }), journal);
    db.exec(`CREATE TABLE "LtDoc" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "title" TEXT);
             CREATE TABLE "LtNote" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "title" TEXT);
             CREATE VIEW "LtView" AS SELECT "title" FROM "LtDoc";`);
    db.close();
    const ctx = new (class LtCtx extends context {
        constructor() { super(); this.env({ type: 'better-sqlite3', connection: file, timeout }); this.dbset(LtDoc); this.dbset(LtNote); }
    })();
    await ctx._ensureReady();
    return { ctx, file };
}

const HOLDER = `
    import Database from 'better-sqlite3';
    const db = new Database(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    db.exec("INSERT INTO LtDoc (title) VALUES ('from the holder')");
    process.stdin.once('data', (ms) => setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0); }, Number(ms)));
    process.stdout.write('held');
`;

/** Another process that has the write lock. `letGoIn(ms)` makes it commit that much later. */
async function holder(file) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', HOLDER, file], { cwd: repo, stdio: ['pipe', 'pipe', 'inherit'] });
    const exit = once(child, 'exit');
    const first = await Promise.race([once(child.stdout, 'data').then(([d]) => String(d)), exit.then(([code]) => `ended with ${code}`)]);
    assert.equal(first, 'held');
    return {
        letGoIn: (ms) => new Promise((resolve, reject) => child.stdin.write(String(ms), (e) => (e ? reject(e) : resolve()))),
        done: async () => { assert.equal((await exit)[0], 0, 'the holder committed'); },
        stop: () => { child.kill(); },
    };
}

/** The lock is with the other process at this moment. */
function assertHeld(file) {
    const probe = new Database(file, { timeout: 0 });
    try { assert.throws(() => probe.exec('BEGIN IMMEDIATE'), (e) => e.code === 'SQLITE_BUSY'); } finally { probe.close(); }
}

const titles = async (ctx) => (await ctx.LtDoc.orderBy('d => d.id').toObjectList()).map(d => d.title);

for (const journal of ['delete', 'wal']) {
    test(`sqlite, ${journal}: lockTable waits until another process lets the write lock go`, async () => {
        const { ctx, file } = await fresh(journal, 20000);
        const other = await holder(file);
        try {
            await ctx.transaction(async () => {
                await other.letGoIn(300);
                assertHeld(file);
                await ctx.database.lockTable(['LtDoc', 'LtNote'], { mode: 'share row exclusive' });
                assertHeld(file);      // by this transaction now
                assert.deepEqual(await titles(ctx), ['from the holder'], 'it reads what the holder wrote');
                await ctx.LtDoc.insert({ title: 'from the waiter' });
            });
            await other.done();
            assert.deepEqual(await titles(ctx), ['from the holder', 'from the waiter']);
        } finally { other.stop(); await ctx.close(); }
    });

    test(`sqlite, ${journal}: a lock that stays away gives SQLITE_BUSY, and the same transaction can ask again`, async () => {
        const { ctx, file } = await fresh(journal, 400);
        const other = await holder(file);
        try {
            await ctx.transaction(async () => {
                const start = performance.now();
                await assert.rejects(ctx.database.lockTable('LtDoc'), (e) => e.code === 'SQLITE_BUSY');
                assert.ok(performance.now() - start >= 300, 'it waited for its timeout');
                // Plenty of time from here on: on a busy machine the other process needs longer than 400 ms to commit
                ctx._SQLEngine.db.pragma('busy_timeout = 20000');
                await other.letGoIn(100);
                assertHeld(file);
                await ctx.database.lockTable('LtDoc');
                assert.deepEqual(await titles(ctx), ['from the holder']);
            });
            await other.done();
        } finally { other.stop(); await ctx.close(); }
    });

    test(`sqlite, ${journal}: after a read lockTable cannot wait; { lock: 'immediate' } always does`, async () => {
        const { ctx, file } = await fresh(journal, 20000);
        const other = await holder(file);
        try {
            await assert.rejects(ctx.transaction(async () => {
                assert.deepEqual(await titles(ctx), []);
                const start = performance.now();
                await assert.rejects(ctx.database.lockTable('LtDoc'), (e) => {
                    assert.ok(performance.now() - start < 10000, 'refused at once, not after the timeout');
                    return e.code === 'SQLITE_BUSY';
                });
                throw new Error('stop');
            }), /stop/);
            await other.letGoIn(300);
            assertHeld(file);
            await ctx.transaction(async () => {
                assert.deepEqual(await titles(ctx), ['from the holder']);
                await ctx.database.lockTable('LtDoc');
            }, { lock: 'immediate' });
            await other.done();
        } finally { other.stop(); await ctx.close(); }
    });
}

test('sqlite: lockTable names the table that does not exist, wherever it stands in the list', async () => {
    const { ctx } = await fresh('delete', 1000);
    try {
        for (const [list, name] of [
            [['LtMissing', 'LtDoc'], 'LtMissing'],
            [['LtDoc', 'LtMissing'], 'LtMissing'],
            [['LtDoc', 'LtMissing', 'LtGone'], 'LtMissing'],
            ['LtMissing', 'LtMissing'],
            [['LtView', 'LtDoc'], 'LtView'],      // a view is no table
            [['LtDoc', 'LtView'], 'LtView'],
        ]) {
            await ctx.transaction(async () => {
                await assert.rejects(ctx.database.lockTable(list), { message: `masterrecord: lockTable — table '${name}' does not exist.` });
            });
        }
        // Another fault of the statement stays what it is.
        ctx.injectFault({ op: 'delete', table: 'LtDoc', error: { message: 'disk I/O error', code: 'SQLITE_IOERR' } });
        await assert.rejects(ctx.transaction(() => ctx.database.lockTable('LtDoc')), (e) => e.code === 'SQLITE_IOERR');
        ctx.clearFaults();
        await ctx.transaction(() => ctx.database.lockTable('LtDoc'));
    } finally { await ctx.close(); }
});

/**
 * A SQLite file deleted and created again at the same path (1.42.0).
 *
 * Repro (1.41): open a context on a file, close it, delete the file, open a
 * new context on the same path and write: "attempt to write a readonly
 * database" (SQLITE_READONLY_DBMOVED), until the pool reaper closed the idle
 * connection 60 s later. The pooled connection outlived close() and still
 * pointed at the deleted file.
 *
 * Now a pooled connection is reused only while its path names the same file
 * (device + inode), close() closes it at once when the file is gone, and
 * context.closeDatabase(path) closes a file's pooled connection on request.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';
const { default: context } = await import('../context.js');
after(() => context.closeAll());

class DrNote {
    id(db) { db.integer().primary().auto(); }
    body(db) { db.string(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-recreate-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const open = async (file) => {
    const Cls = class extends context { constructor() { super(); this.env({ type: 'better-sqlite3', connection: file }); this.dbset(DrNote); } };
    const ctx = new Cls();
    await ctx._ensureReady();
    await ctx.query('CREATE TABLE IF NOT EXISTS "DrNote" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "body" TEXT)');
    return ctx;
};
const poolEntries = (file) => context.getPoolStats().filter(s => s.key === `sqlite:${file}`);

test('delete a closed database file and create it again: the new context writes at once', async () => {
    const file = path.join(root, 'a', 'source.sqlite');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const first = await open(file);
    await first.DrNote.insert({ body: 'old' });
    await first.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });

    fs.mkdirSync(path.dirname(file), { recursive: true });
    const second = await open(file);
    await second.DrNote.insert({ body: 'new' });
    assert.deepEqual((await second.DrNote.asNoTracking().toList()).map(r => r.body), ['new'], 'the new file, not the old one');
    await second.close();
});

test('a file replaced while a context is open: the open context keeps its file, a new context gets the new one', async () => {
    const file = path.join(root, 'b.sqlite');
    const holder = await open(file);
    await holder.DrNote.insert({ body: 'held' });
    fs.rmSync(file);
    const fresh = await open(file);
    await fresh.DrNote.insert({ body: 'fresh' });
    assert.deepEqual((await fresh.DrNote.asNoTracking().toList()).map(r => r.body), ['fresh']);
    assert.deepEqual((await holder.DrNote.asNoTracking().toList()).map(r => r.body), ['held'], 'the old connection still serves its context');
    await holder.close();     // closes the retired connection
    await fresh.close();
    assert.equal(poolEntries(file).length, 1, 'one pooled entry for the path: the new file');
});

test('close() closes the pooled connection at once when its file was deleted', async () => {
    const file = path.join(root, 'c.sqlite');
    const ctx = await open(file);
    fs.rmSync(file);
    await ctx.close();
    assert.equal(poolEntries(file).length, 0);
});

test('closeDatabase(path) closes an idle pooled connection and refuses while a context is open', async () => {
    const file = path.join(root, 'd.sqlite');
    const ctx = await open(file);
    await assert.rejects(context.closeDatabase(file), /1 open context\(s\) still use this database/);
    await ctx.close();
    assert.equal(poolEntries(file).length, 1, 'kept open and idle after close (MR_POOL_IDLE_MS)');
    assert.equal(await context.closeDatabase(file), true);
    assert.equal(poolEntries(file).length, 0);
    assert.equal(await context.closeDatabase(file), false, 'nothing left to close');
    assert.equal(await context.closeDatabase(path.relative(process.cwd(), file)), false, 'a relative path names the same file');
    await assert.rejects(context.closeDatabase(''), /expects the path/);
    // The file is unchanged and opens again.
    const again = await open(file);
    assert.equal(await again.DrNote.count(), 0);
    await again.close();
});

test('the same file still shares one pooled connection between contexts', async () => {
    const file = path.join(root, 'e.sqlite');
    const a = await open(file);
    const b = await open(file);
    assert.equal(a._SQLEngine, b._SQLEngine);
    assert.equal(poolEntries(file)[0].refCount, 2);
    await a.close();
    await b.close();
});

// Until 1.56.0: "This context is closed".
test('ensureDeleted(), then ensureCreated() on the same context: a new, empty database', async () => {
    const file = path.join(root, 'f.sqlite');
    const Cls = class extends context { constructor() { super(); this.env({ type: 'better-sqlite3', connection: file }); this.dbset(DrNote); } };
    const ctx = new Cls();
    const heard = [];
    ctx.on('command', (c) => heard.push(c.sql));
    for (let round = 1; round <= 2; round++) {
        assert.equal(await ctx.database.ensureCreated(), true);
        assert.equal(await ctx.database.ensureCreated(), false);
        await ctx.DrNote.insert({ body: 'one' });
        const row = ctx.DrNote.new();
        row.body = 'two';
        await ctx.saveChanges();
        assert.equal(await ctx.DrNote.count(), 2, `round ${round}`);
        assert.ok(heard.some(sql => /INSERT/.test(sql)), 'its listeners hear the new connection');
        heard.length = 0;
        assert.equal(await ctx.database.ensureDeleted(), true);
        assert.equal(fs.existsSync(file), false);
        assert.equal(await ctx.database.ensureDeleted(), false);
        await assert.rejects(async () => ctx.DrNote.toList(), /closed/);
    }
    await ctx.close();
    assert.equal(poolEntries(file).length, 0);
});

/**
 * An inline connection needs no environment name (1.42.0).
 *
 * The environment name ('master' or NODE_ENV) picks env.<name>.json. Before
 * 1.42.0 env() asked for it even when the connection was given inline and no
 * file was read, so a library opening its own SQLite file had to set a
 * process-wide variable first ("No environment specified").
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

delete process.env.master;
delete process.env.NODE_ENV;
delete process.env.MASTERRECORD_SCHEMA_ONLY;
process.env.MR_SILENT_MIGRATIONS = 'true';
const { default: context } = await import('../context.js');
after(() => context.closeAll());

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-noenv-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

class NeNote {
    id(db) { db.integer().primary().auto(); }
    body(db) { db.string(); }
}

test('an inline SQLite config works with neither master nor NODE_ENV set', async () => {
    class InlineCtx extends context {
        constructor() { super(); this.env({ type: 'better-sqlite3', connection: path.join(root, 'inline.sqlite') }); this.dbset(NeNote); }
    }
    const ctx = new InlineCtx();
    await ctx.database.ensureCreated();
    await ctx.NeNote.insert({ body: 'hello' });
    assert.equal(await ctx.NeNote.count(), 1);
    await ctx.close();
});

test('an env-file folder still needs an environment name', () => {
    class FileCtx extends context {
        constructor() { super(); this.env(path.join(root, 'config', 'environments')); this.dbset(NeNote); }
    }
    assert.throws(() => new FileCtx(), /No environment specified/);
});

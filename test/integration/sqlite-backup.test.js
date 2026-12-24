/**
 * ctx.database.backup(file), new in 1.62: a copy of a SQLite database that is in use.
 *
 * SQLite always runs; MySQL and PostgreSQL, which refuse, run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: masterrecord } = await import('../../MasterRecord.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-backup-'));
process.env.master = process.env.master || 'testing';
after(async () => { await masterrecord.context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

class BkNote {
    id(db) { db.integer().primary().auto(); }
    body(db) { db.text(); }
}
const open = (target) => new (class backupContext extends masterrecord.context { constructor() { super(); this.env(target); this.dbset(BkNote); } })();
const file = (name) => path.join(root, name);
const lite = (name) => open({ type: 'sqlite', connection: file(name) });
const rows = (ctx) => ctx.BkNote.count();

for (const mode of ['WAL', 'DELETE']) {
    test(`the copy holds what is committed, journal_mode ${mode}`, async () => {
        const ctx = lite(`${mode}.sqlite3`);
        await ctx.database.ensureCreated();
        await ctx.database.pragma('journal_mode', mode);
        await ctx.BkNote.insert(Array.from({ length: 300 }, (_, i) => ({ body: `${i} ${'x'.repeat(2000)}` })));
        if (mode === 'WAL') assert.ok(fs.statSync(`${file('WAL.sqlite3')}-wal`).size > 0, 'rows are still in the -wal file');

        await ctx.database.backup(file(`${mode}-copy.sqlite3`));
        assert.ok(!fs.existsSync(`${file(`${mode}-copy.sqlite3`)}-wal`), 'the copy is one file');
        const copy = lite(`${mode}-copy.sqlite3`);
        assert.equal(await rows(copy), 300);
        assert.equal(await copy.database.pragma('integrity_check'), 'ok');

        await ctx.BkNote.insert({ body: 'later' });
        assert.equal(await rows(copy), 300, 'the copy is on its own');
        await ctx.database.backup(file(`${mode}-again.sqlite3`));
        assert.equal(await rows(lite(`${mode}-again.sqlite3`)), 301);
    });
}

test('a transaction that is open is not in the copy', async () => {
    const ctx = lite('open.sqlite3');
    await ctx.database.ensureCreated();
    await ctx.database.pragma('journal_mode', 'WAL');
    await ctx.BkNote.insert({ body: 'committed' });
    await ctx.transaction(async () => {
        await ctx.BkNote.insert({ body: 'not yet' });
        await ctx.database.backup(file('open-copy.sqlite3'));
    });
    assert.equal(await rows(ctx), 2);
    assert.equal(await rows(lite('open-copy.sqlite3')), 1);
});

test('another process may write all the while: the copy ends and is whole', async () => {
    const ctx = lite('busy.sqlite3');
    await ctx.database.ensureCreated();
    await ctx.database.pragma('journal_mode', 'WAL');
    await ctx.BkNote.insert(Array.from({ length: 4000 }, () => ({ body: 'x'.repeat(2000) })));
    const writer = spawn(process.execPath, ['--input-type=module', '-e', `
        import Database from 'better-sqlite3';
        const db = new Database(${JSON.stringify(file('busy.sqlite3'))}, { timeout: 5000 });
        const add = db.prepare('INSERT INTO BkNote (body) VALUES (?)');
        let said = false;
        setInterval(() => { add.run('from outside'); if (!said) { said = true; console.log('writing'); } }, 1);
    `], { cwd: path.resolve(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'inherit'] });
    try {
        await once(writer.stdout, 'data');
        await ctx.database.backup(file('busy-copy.sqlite3'));
    } finally {
        writer.kill();
        await once(writer, 'exit');
    }
    const copy = lite('busy-copy.sqlite3');
    const inCopy = await rows(copy);
    assert.ok(inCopy > 4000 && inCopy <= await rows(ctx), `${inCopy} rows`);
    assert.equal(await copy.database.pragma('integrity_check'), 'ok');
});

test('it says what is wrong and leaves no half file', async () => {
    const ctx = lite('wrong.sqlite3');
    await ctx.database.ensureCreated();
    fs.writeFileSync(file('taken.sqlite3'), 'mine');
    await assert.rejects(ctx.database.backup(file('taken.sqlite3')), /does not write over/);
    assert.equal(fs.readFileSync(file('taken.sqlite3'), 'utf8'), 'mine');
    await assert.rejects(ctx.database.backup(), /takes the path/);
    await assert.rejects(ctx.database.backup(file('no-folder/copy.sqlite3')));
});

for (const [name, target, variable] of [['mysql', mysqlTarget(), 'MR_TEST_MYSQL_URL'], ['postgres', postgresTarget(), 'MR_TEST_PG_URL']]) {
    test(`${name}: refused, with the tool to use`, { skip: target ? false : `set ${variable} to run` }, async () => {
        await assert.rejects(open(target).database.backup(file(`${name}.sqlite3`)), /pg_dump or mysqldump/);
        assert.ok(!fs.existsSync(file(`${name}.sqlite3`)));
    });
}

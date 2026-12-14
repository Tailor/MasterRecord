/**
 * sumLength(): the total characters of a text column, on every engine.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js). Characters, not bytes:
 * 'é' is one, '日本' is two, on every engine.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());

class SlNote {
    id(db) { db.integer().primary().auto(); }
    team(db) { db.string(); }
    body(db) { db.text().nullable(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-sumlength-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

// Team a: 'hello' (5), 'é' (1), NULL; team b: '日本' (2), '' (0).
async function seeded(eng) {
    const master = `sumlength_${eng.name}`;
    const ctxName = `SumLengthCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(SlNote); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const charset = eng.name === 'mysql' ? ' CHARACTER SET utf8mb4' : '';
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    await run(`DROP TABLE IF EXISTS ${q('SlNote')}`);
    await run(`CREATE TABLE ${q('SlNote')} (${q('id')} ${pk}, ${q('team')} VARCHAR(20), ${q('body')} TEXT NULL)${charset}`);
    for (const [team, body] of [['a', 'hello'], ['a', 'é'], ['a', null], ['b', '日本'], ['b', '']]) {
        const row = ctx.SlNote.new();
        row.team = team;
        row.body = body;
        ctx.SlNote.add(row);
    }
    await ctx.saveChanges();
    return ctx;
}

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    let ctx;
    const ready = async () => (ctx ||= await seeded(eng));

    test(`[${eng.name}] sumLength() counts characters, skips NULL, follows the filter`, { skip }, async () => {
        const c = await ready();
        assert.equal(await c.SlNote.sumLength('body'), 8);
        assert.equal(await c.SlNote.where('n => n.team == $$', 'a').sumLength('body'), 6);
        assert.equal(await c.SlNote.where('n => n.team == $$', 'b').sumLength('body'), 2);
        assert.equal(typeof (await c.SlNote.sumLength('body')), 'number');
    });

    test(`[${eng.name}] sumLength() is 0 with no rows, and refuses a non-column`, { skip }, async () => {
        const c = await ready();
        assert.equal(await c.SlNote.where('n => n.team == $$', 'nobody').sumLength('body'), 0);
        assert.equal(await c.SlNote.where('n => n.team == $$ && n.body == null', 'a').sumLength('body'), 0);
        await assert.rejects(() => c.SlNote.sumLength('nope'), /sumLength\('nope'\).*not a column/);
        await assert.rejects(() => c.SlNote.sumLength(), /sumLength\(field\) requires a column name/);
    });
}

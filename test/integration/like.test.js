/**
 * like() / ilike() / NOT LIKE and escapeLike(), the same rows on every engine.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js).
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
const { escapeLike } = await import('../../QueryLanguage/likeSql.js');
const { default: masterrecord } = await import('../../MasterRecord.js');

class LkNote {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(); }
    body(db) { db.string().nullable(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-like-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

const NOTES = [
    ['Fix Login', 'the LOGIN page'],
    ['fix logout', null],
    ['100% done', 'percent'],
    ['100 percent', 'no sign'],
    ['snake_case', 'underscore'],
    ['snakeXcase', 'no underscore'],
    ['C:\\temp', 'backslash'],
    ['Acme, Inc.', 'comma'],
];

async function seeded(eng) {
    const master = `like_${eng.name}`;
    const ctxName = `LikeCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(LkNote); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (s, p = []) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run(...p) : ctx.query(s, p));
    await run(`DROP TABLE IF EXISTS ${q('LkNote')}`);
    await run(`CREATE TABLE ${q('LkNote')} (${q('id')} ${pk}, ${q('title')} VARCHAR(100), ${q('body')} VARCHAR(100) NULL)`);
    const marks = eng.name === 'postgres' ? '$1, $2' : '?, ?';
    for (const n of NOTES) await run(`INSERT INTO ${q('LkNote')} (${q('title')}, ${q('body')}) VALUES (${marks})`, n);
    return ctx;
}

const titles = (rows) => rows.map((r) => r.title).sort();

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    let ctx;
    const ready = async () => (ctx ||= await seeded(eng));

    test(`[${eng.name}] ilike() ignores case; like() keeps it`, { skip }, async () => {
        const c = await ready();
        assert.deepEqual(titles(await c.LkNote.where('n => n.title.ilike($$)', 'fix log%').toList()), ['Fix Login', 'fix logout']);
        // like() follows the database's own case rule: case-sensitive on PostgreSQL,
        // case-insensitive for ASCII on SQLite and on MySQL's default collation.
        const plain = titles(await c.LkNote.where('n => n.title.like($$)', 'fix log%').toList());
        assert.deepEqual(plain, eng.name === 'postgres' ? ['fix logout'] : ['Fix Login', 'fix logout']);
    });

    test(`[${eng.name}] escapeLike() makes % _ and \\ match literally`, { skip }, async () => {
        const c = await ready();
        assert.deepEqual(titles(await c.LkNote.where('n => n.title.like($$)', `%${escapeLike('100%')}%`).toList()), ['100% done']);
        assert.deepEqual(titles(await c.LkNote.where('n => n.title.like($$)', `${escapeLike('snake_')}%`).toList()), ['snake_case']);
        assert.deepEqual(titles(await c.LkNote.where('n => n.title.ilike($$)', `%${escapeLike('C:\\')}%`).toList()), ['C:\\temp']);
        assert.deepEqual(titles(await c.LkNote.where('n => n.title.like($$)', `%${masterrecord.escapeLike(', ')}%`).toList()), ['Acme, Inc.']);
    });

    test(`[${eng.name}] !x.ilike() is NOT LIKE; || across columns; and() and count()`, { skip }, async () => {
        const c = await ready();
        const term = `%${escapeLike('login')}%`;
        const either = c.LkNote.where('n => n.title.ilike($$) || n.body.ilike($$)', term, term);
        assert.deepEqual(titles(await either.toList()), ['Fix Login']);
        assert.equal(await c.LkNote.where('n => n.id > $$', 0).and('n => n.title.ilike($$) || n.body.ilike($$)', '%percent%', '%percent%').count(), 2);
        const not = await c.LkNote.where('n => !n.title.ilike($$)', 'fix%').toList();
        assert.equal(not.length, NOTES.length - 2);
        assert.ok(!titles(not).includes('Fix Login'));
    });
}

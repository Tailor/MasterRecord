/**
 * Cross-engine tests for 1.38.0:
 *  - ctx.database.listIndexes() returns each index's columns, in index order;
 *  - schema.dropColumn() drops a column a hand-made index covers (SQLite refused before);
 *  - two .like() in an OR group inside an AND keep their own values;
 *  - .any() in an OR group inside an AND, with lists and subqueries;
 *  - .any([]) matches no row and !x.any([]) every row.
 *
 * SQLite always runs; MySQL/PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: context } = await import('../../context.js');
const { default: schema } = await import('../../Migrations/schema.js');

// Close every pool the contexts opened, or the MySQL/PostgreSQL pools keep the process alive.
after(() => context.closeAll());

class IxJob {
    id(db) { db.integer().primary().auto(); }
    status(db) { db.string(); }
    mode(db) { db.string(); }
    kind(db) { db.string(); }
    peer_app(db) { db.string().nullable(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-ix-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function fresh(eng) {
    const master = `ix_${eng.name}`;
    const ctxName = `IxCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(IxJob); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    await run(`DROP TABLE IF EXISTS ${q('IxJob')}`);
    await run(`CREATE TABLE ${q('IxJob')} (${q('id')} ${pk}, ${q('status')} VARCHAR(40) NOT NULL, ${q('mode')} VARCHAR(40) NOT NULL, ${q('kind')} VARCHAR(40) NOT NULL, ${q('peer_app')} VARCHAR(40) NULL)`);
    await run(`CREATE INDEX ${q('ix_ixjob_mode_kind')} ON ${q('IxJob')} (${q('mode')}, ${q('kind')})`);
    await run(`CREATE UNIQUE INDEX ${q('ux_ixjob_kind_status')} ON ${q('IxJob')} (${q('kind')}, ${q('status')}, ${q('id')})`);
    await run(`CREATE INDEX ${q('ix_handmade')} ON ${q('IxJob')} (${q('peer_app')})`);
    for (const [status, mode, kind] of [['queued', 'live', 'a.b'], ['running', 'batch', 'a_b'], ['done', 'live', 'axb'], ['queued', 'batch', 'zz']]) {
        const r = ctx.IxJob.new();
        Object.assign(r, { status, mode, kind });
        ctx.IxJob.add(r);
    }
    await ctx.saveChanges();
    return { ctx, Cls };
}

const kinds = (rows) => rows.map((r) => r.kind).sort();

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`[${eng.name}] listIndexes() gives each index's columns in order`, { skip }, async () => {
        const { ctx } = await fresh(eng);
        const ix = await ctx.database.listIndexes('IxJob');
        const byName = Object.fromEntries(ix.map((i) => [i.name, i]));
        assert.deepEqual(byName.ix_ixjob_mode_kind.columns, ['mode', 'kind']);
        assert.equal(byName.ix_ixjob_mode_kind.unique, false);
        assert.deepEqual(byName.ux_ixjob_kind_status.columns, ['kind', 'status', 'id']);
        assert.equal(byName.ux_ixjob_kind_status.unique, true);
        assert.deepEqual(byName.ix_handmade.columns, ['peer_app']);
    });

    test(`[${eng.name}] dropColumn drops a column a hand-made index covers`, { skip }, async () => {
        const { ctx, Cls } = await fresh(eng);
        const sch = new schema(Cls);
        await sch._ensureReady();
        sch.fullTable = { __name: 'IxJob' };
        await sch.dropColumn({ tableName: 'IxJob', name: 'peer_app' });
        const cols = (await ctx.database.getColumns('IxJob')).map((c) => c.name);
        assert.ok(!cols.includes('peer_app'));
        const names = (await ctx.database.listIndexes('IxJob')).map((i) => i.name);
        assert.ok(!names.includes('ix_handmade'));
        assert.ok(names.includes('ix_ixjob_mode_kind'), 'indexes on other columns stay');
    });

    test(`[${eng.name}] two like() in an OR group inside an AND keep their own values`, { skip }, async () => {
        const { ctx } = await fresh(eng);
        const rows = await ctx.IxJob.where('j => j.status == $$ && (j.kind.like($$) || j.kind.like($$))', 'queued', 'a.%', 'z%').toList();
        assert.deepEqual(kinds(rows), ['a.b', 'zz']);
        const n = await ctx.IxJob.where('j => j.mode == $$ && (j.kind.ilike($$) || j.status.like($$))', 'batch', 'A\\_%', 'q%').count();
        assert.equal(n, 2);
    });

    test(`[${eng.name}] any() in an OR group inside an AND, lists and subqueries`, { skip }, async () => {
        const { ctx } = await fresh(eng);
        const rows = await ctx.IxJob.where('j => j.status.any($$) && (j.mode.any($$) || j.kind.any($$))', ['queued', 'running'], ['live'], ['a_b']).toList();
        assert.deepEqual(kinds(rows), ['a.b', 'a_b']);
        const live = ctx.IxJob.where('x => x.mode == $$', 'live').select('x => x.id');
        const zz = ctx.IxJob.where('x => x.kind == $$', 'zz').select('x => x.id');
        const rows2 = await ctx.IxJob.where('j => j.status != $$ && (j.id.any($$) || j.id.any($$))', 'done', live, zz).toList();
        assert.deepEqual(kinds(rows2), ['a.b', 'zz']);
    });

    test(`[${eng.name}] any([]) matches no row; !x.any([]) every row`, { skip }, async () => {
        const { ctx } = await fresh(eng);
        assert.equal(await ctx.IxJob.where('j => j.status.any($$)', []).count(), 0);
        assert.equal(await ctx.IxJob.where('j => !j.status.any($$)', []).count(), 4);
        assert.deepEqual(kinds(await ctx.IxJob.where('j => j.mode == $$ && (j.kind.any($$) || j.status == $$)', 'live', [], 'done').toList()), ['axb']);
        assert.equal(await ctx.IxJob.where('j => j.id.any($$)', []).executeUpdate({ status: 'x' }), 0);
        // an empty list anywhere but .any() is still an error
        await assert.rejects(async () => ctx.IxJob.where('j => j.status == $$', []).toList());
    });
}

/**
 * Schema operations used outside the migration runner (a script or a test):
 * they work, or they throw. None of them logs and does nothing.
 *
 * Repro (1.40): `class M extends masterrecord.schema {}; const m = new M(Ctx);
 * await m.init({}); await m.dropColumn({ tableName: 'T', name: 'c' })` logged
 * "Must call the addTable function." and left the column in place, because
 * dropColumn/alterColumn required init() to be handed the runner's table
 * object even though they never used it.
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
import schema from '../../Migrations/schema.js';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());
process.env.MR_SILENT_MIGRATIONS = 'true';

class SoNote {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string().nullable(); }
    score(db) { db.string().nullable(); }      // the table starts with INTEGER: alterColumn makes it text
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-schema-script-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function fresh(eng) {
    const master = `schemascript_${eng.name}`;
    const ctxName = `SchemaScriptCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(SoNote); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    await run(`DROP TABLE IF EXISTS ${q('SoNote')}`);
    await run(`CREATE TABLE ${q('SoNote')} (${q('id')} ${pk}, ${q('title')} VARCHAR(100) NULL, ${q('score')} INTEGER NULL, ${q('obsolete')} VARCHAR(20) NULL)`);
    await run(`INSERT INTO ${q('SoNote')} (${q('title')}, ${q('score')}, ${q('obsolete')}) VALUES ('kept', 7, 'gone')`);
    return { ctx, Cls };
}

const columns = async (ctx) => (await ctx._SQLEngine.getTableInfo('SoNote')).map(c => c.name).sort();
const columnType = async (eng, ctx, name) => {
    const info = (await ctx._SQLEngine.getTableInfo('SoNote')).find(c => c.name === name);
    return String(eng.name === 'sqlite' ? info.type : info.data_type).toLowerCase();
};

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`${eng.name}: schema operations work from a script (init({}), no migration runner)`, { skip }, async () => {
        const { ctx, Cls } = await fresh(eng);
        class Script extends schema {}
        const m = new Script(Cls);
        await m.init({});

        // The reported repro: dropColumn used to log and do nothing.
        await m.dropColumn({ tableName: 'SoNote', name: 'obsolete' });
        assert.deepEqual(await columns(ctx), ['id', 'score', 'title']);
        await m.dropColumn({ tableName: 'SoNote', name: 'obsolete' });   // already gone: still a no-op

        // alterColumn: the column's type changes (SQLite rebuilds the table
        // from its registered entity, keeping the row).
        await m.alterColumn({ tableName: 'SoNote', name: 'score', type: 'string', nullable: true });
        assert.match(await columnType(eng, ctx, 'score'), /text|varchar|character varying/);
        const rows = await ctx.SoNote.asNoTracking().toList();
        assert.equal(rows.length, 1);
        assert.equal(String(rows[0].score), '7');

        // Index and rename operations run too.
        await m.createIndex({ tableName: 'SoNote', columnName: 'title', indexName: 'ix_sonote_title' });
        const names = async () => (await ctx.database.listIndexes('SoNote')).map(i => i.name);
        assert.ok((await names()).includes('ix_sonote_title'));
        await m.dropIndex({ tableName: 'SoNote', columnName: 'title', indexName: 'ix_sonote_title' });
        assert.ok(!(await names()).includes('ix_sonote_title'));
        await m.renameColumn({ tableName: 'SoNote', name: 'title', newName: 'heading' });
        assert.deepEqual(await columns(ctx), ['heading', 'id', 'score']);

        // The same instance also works without init() at all.
        const bare = new Script(Cls);
        await bare.renameColumn({ tableName: 'SoNote', name: 'heading', newName: 'title' });
        assert.deepEqual(await columns(ctx), ['id', 'score', 'title']);

        // Incomplete input throws instead of being skipped.
        await assert.rejects(m.alterColumn(undefined), /alterColumn requires/);
        await assert.rejects(m.createIndex(undefined), /createIndex requires/);
        await assert.rejects(m.dropColumn({ tableName: 'SoNote' }), /incomplete column definition/);
    });
}

test('a schema whose context has no database throws instead of doing nothing', async () => {
    class NoDb extends context { constructor() { super(); } }
    class Script extends schema {}
    const m = new Script(NoDb);
    await m.init({});
    for (const [op, arg] of [
        ['dropColumn', { tableName: 'T', name: 'c' }],
        ['alterColumn', { tableName: 'T', name: 'c', type: 'string' }],
        ['dropNotNull', { tableName: 'T', name: 'c' }],
        ['createIndex', { tableName: 'T', columnName: 'c', indexName: 'ix' }],
        ['dropIndex', { tableName: 'T', columnName: 'c', indexName: 'ix' }],
        ['renameColumn', { tableName: 'T', name: 'c', newName: 'd' }],
        ['renameTable', { tableName: 'T', newName: 'U' }],
        ['createTable', { __name: 'T' }],
        ['dropTable', { __name: 'T' }],
    ]) {
        await assert.rejects(m[op](arg), /no database dialect is active/, op);
    }
});

// 1.41.0 (unpublished) began requiring tableName for dropIndex/dropCompositeIndex even where the
// statement drops by name alone, which broke `down()` steps that never passed it (Bookbag SSO).
for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`${eng.name}: an index is dropped by its name; only MySQL needs the table`, { skip }, async () => {
        const { ctx, Cls } = await fresh(eng);
        class Script extends schema {}
        const m = new Script(Cls);
        await m.init({});
        const names = async () => (await ctx.database.listIndexes('SoNote')).map(i => i.name);

        await m.createCompositeIndex({ tableName: 'SoNote', columns: ['title', 'score'], indexName: 'ix_sonote_title_score' });
        await m.createIndex({ tableName: 'SoNote', columnName: 'title', indexName: 'ix_sonote_title_only' });
        assert.ok((await names()).includes('ix_sonote_title_score'));
        assert.ok((await names()).includes('ix_sonote_title_only'));

        if (eng.name === 'mysql') {
            await assert.rejects(m.dropCompositeIndex({ indexName: 'ix_sonote_title_score' }), /tableName on MySQL/);
            await assert.rejects(m.dropIndex({ indexName: 'ix_sonote_title_only' }), /tableName on MySQL/);
            await m.dropCompositeIndex({ indexName: 'ix_sonote_title_score', tableName: 'SoNote' });
            await m.dropIndex({ indexName: 'ix_sonote_title_only', tableName: 'SoNote', columnName: 'title' });
        } else {
            await m.dropCompositeIndex({ indexName: 'ix_sonote_title_score' });
            await m.dropIndex({ indexName: 'ix_sonote_title_only' });
        }
        assert.ok(!(await names()).includes('ix_sonote_title_score'), 'composite index dropped');
        assert.ok(!(await names()).includes('ix_sonote_title_only'), 'index dropped');

        await assert.rejects(m.dropCompositeIndex({}), /dropCompositeIndex requires \{ indexName \}/);
        await assert.rejects(m.dropIndex({ indexName: true }), /dropIndex requires/);
    });
}

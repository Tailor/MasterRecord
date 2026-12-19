/**
 * notNullable({ allowEmpty: true }): a required text column that may hold ''.
 *
 * A required string column refuses a blank string on save. A column declared
 * allowEmpty accepts it, on every write path and engine, and still refuses null.
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js).
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

process.env.MR_SILENT_MIGRATIONS = 'true';
const { default: context } = await import('../../context.js');
const { default: schema } = await import('../../Migrations/schema.js');
const { default: Migration } = await import('../../Migrations/migrations.js');
const { default: EntityModel } = await import('../../Entity/entityModel.js');

after(() => context.closeAll());

class AeDraft {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string().notNullable(); }
    body(db) { db.text().notNullable({ allowEmpty: true }); }
    label(db) { db.string().notNullable({ allowEmpty: true }); }
}
/** The same model without the option: what a snapshot made before it holds. */
const AeDraftBefore = { AeDraft: class AeDraft {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string().notNullable(); }
    body(db) { db.text().notNullable(); }
    label(db) { db.string().notNullable(); }
} }.AeDraft;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-allow-empty-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

function contextClass(eng, Model = AeDraft) {
    const master = `allowempty_${eng.name}`;
    const ctxName = `AllowEmptyCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    return { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(Model); }
    } }[ctxName];
}

async function fresh(eng) {
    const Cls = contextClass(eng);
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const ops = new (class extends schema {})(Cls);
    const migration = new Migration();
    const table = migration.buildUpObject([], migration.cleanEntities(ctx.__entities));
    await ops.init(table);
    if (await ctx.database.tableExists('AeDraft')) await ops.dropTable(table.AeDraft);
    await ops.createTable(table.AeDraft);
    return ctx;
}

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`[${eng.name}] every write path stores '' in an allowEmpty column`, { skip }, async () => {
        const ctx = await fresh(eng);
        const row = await ctx.AeDraft.insert({ title: 'T', body: '', label: '  ' });
        assert.equal(row.body, '');
        assert.equal(row.label, '  ', 'spaces are kept as written');

        const added = ctx.AeDraft.new();
        Object.assign(added, { title: 'A', body: '', label: '' });
        ctx.AeDraft.add(added);
        await ctx.saveChanges();
        const read = async (id) => (await ctx.AeDraft.where('d => d.id == $$', id).toObjectList())[0];
        assert.equal((await read(added.id)).body, '');

        added.body = 'filled';
        await ctx.saveChanges();
        assert.equal((await read(added.id)).body, 'filled');
        added.body = '';
        await ctx.saveChanges();
        assert.equal((await read(added.id)).body, '', 'a tracked update back to empty');

        assert.equal(await ctx.AeDraft.where('d => d.id == $$', row.id).executeUpdate({ body: 'x' }), 1);
        assert.equal(await ctx.AeDraft.where('d => d.id == $$', row.id).executeUpdate({ body: '' }), 1);
        assert.equal((await read(row.id)).body, '');
    });

    test(`[${eng.name}] null and undefined are still refused, and so is '' without the option`, { skip }, async () => {
        const ctx = await fresh(eng);
        await assert.rejects(() => ctx.AeDraft.insert({ title: 'T', body: null, label: '' }), /column body is a required Field/);
        await assert.rejects(() => ctx.AeDraft.insert({ title: 'T', label: '' }), /column body is a required Field/);
        await assert.rejects(() => ctx.AeDraft.insert({ title: '', body: '', label: '' }), /column title is a required Field/);
        await assert.rejects(() => ctx.AeDraft.insert({ title: '   ', body: '', label: '' }), /column title is a required Field/);
        assert.equal(await ctx.AeDraft.count(), 0);

        const row = ctx.AeDraft.new();
        Object.assign(row, { title: 'T', body: 'b', label: 'l' });
        ctx.AeDraft.add(row);
        await ctx.saveChanges();
        row.title = '';
        await assert.rejects(async () => { await ctx.saveChanges(); }, (e) => /column title is a required Field/.test(String(e?.message ?? e)));
        ctx.clearChangeTracker();
        const again = await ctx.AeDraft.where('d => d.id == $$', row.id).single();
        again.body = null;
        await assert.rejects(async () => { await ctx.saveChanges(); }, (e) => /column body is a required Field/.test(String(e?.message ?? e)));
        ctx.clearChangeTracker();
    });

    test(`[${eng.name}] the column is NOT NULL in the table`, { skip }, async () => {
        const ctx = await fresh(eng);
        const columns = new Map((await ctx.database.getColumns('AeDraft')).map((c) => [c.name, c.nullable]));
        assert.equal(columns.get('body'), false);
        assert.equal(columns.get('label'), false);
    });
}

test('adding or removing the option is not a schema change', async () => {
    const eng = ENGINES[0];
    const entities = (Model) => { const ctx = new (contextClass(eng, Model))(); return new Migration().cleanEntities(ctx.__entities); };
    const before = JSON.parse(JSON.stringify(entities(AeDraftBefore))), now = entities(AeDraft);
    const migration = new Migration();
    assert.equal(migration.hasChanges(before, now), false);
    assert.equal(migration.hasChanges(JSON.parse(JSON.stringify(now)), entities(AeDraftBefore)), false);
    assert.equal(JSON.stringify(now).includes('allowEmpty'), false, 'the snapshot does not hold it');
});

test('a wrong option is refused when the model is read', () => {
    const column = () => new EntityModel('body').text();
    for (const bad of [null, true, [], {}, { allowEmpty: 'yes' }, { allowEmpty: true, empty: true }, { allowempty: true }]) {
        assert.throws(() => column().notNullable(bad), /notNullable\(\) on 'body' takes \{ allowEmpty/);
    }
    assert.equal(column().notNullable({ allowEmpty: true }).obj.allowEmpty, true);
    assert.equal('allowEmpty' in column().notNullable({ allowEmpty: true }).notNullable().obj, false);
    assert.equal('allowEmpty' in column().notNullable({ allowEmpty: false }).obj, false);
});

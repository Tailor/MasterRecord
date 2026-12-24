/**
 * The table that the foreign key of a belongsTo() points at, and the rule that stands at the parent's list.
 *
 * Until 1.61.0
 *   - the key named the class that the relation names: a table that does not exist when the context has a tablePrefix
 *     or when the class is a derived type. SQLite then refused every new row, MySQL and PostgreSQL the table;
 *   - belongsTo('team') for a class Team did the same on PostgreSQL;
 *   - with a tablePrefix the seeds of a child could come before those of its parent;
 *   - no migration was made when hasMany() or hasOne() got stopCascadeOnDelete() or lost it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engines } from './tables.js';
import { project } from './migrationProject.js';

/** The foreign keys of a table, as `column -> table, rule`. */
async function foreignKeys(eng, db, table) {
    if (eng.name === 'sqlite') return (await db.query(`PRAGMA foreign_key_list([${table}])`)).map(k => `${k.from} -> ${k.table}, ${k.on_delete}`).sort();
    const sql = eng.name === 'mysql'
        ? `SELECT k.COLUMN_NAME AS c, k.REFERENCED_TABLE_NAME AS t, r.DELETE_RULE AS d FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
           JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.TABLE_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
           WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = '${table}' AND k.REFERENCED_TABLE_NAME IS NOT NULL`
        : `SELECT a.attname AS c, p.relname AS t, CASE f.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' ELSE 'RESTRICT' END AS d
           FROM pg_constraint f JOIN pg_class o ON o.oid = f.conrelid JOIN pg_class p ON p.oid = f.confrelid JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = f.conkey[1]
           WHERE f.contype = 'f' AND o.relname = '${table}'`;
    return (await db.query(sql)).map(k => `${k.c} -> ${k.t}, ${k.d}`).sort();
}

class PtTeam { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } players(db) { db.hasMany('PtPlayer', 'team_id').stopCascadeOnDelete(); } }
class PtPlayer { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } Team(db) { db.belongsTo('PtTeam', 'team_id').nullable(); } Friend(db) { db.belongsTo('PtPlayer', 'friend_id').nullable(); } }
class PtPet { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class PtCat { lives(db) { db.integer(); } toys(db) { db.hasMany('PtToy', 'cat_id').stopCascadeOnDelete(); } }
class PtToy { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } Cat(db) { db.belongsTo('PtCat', 'cat_id').nullable(); } }
class PtFan { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } Team(db) { db.belongsTo('ptteam', 'team_id'); } }

for (const eng of engines('parent-tables')) {
    test(`[${eng.name}] with a tablePrefix a foreign key points at the table that has the prefix`, eng.opts, async () => {
        const { db } = await eng.open([PtTeam, PtPlayer], { before: (ctx) => { ctx.tablePrefix = 'pt_'; } });
        assert.deepEqual(await foreignKeys(eng, db, 'pt_PtPlayer'), ['friend_id -> pt_PtPlayer, CASCADE', 'team_id -> pt_PtTeam, SET NULL']);
        const team = await db.pt_PtTeam.insert({ name: 'red' });
        const ann = await db.pt_PtPlayer.insert({ name: 'ann', team_id: team.id });
        await db.pt_PtPlayer.insert({ name: 'bob', team_id: team.id, friend_id: ann.id });
        await assert.rejects(() => db.pt_PtPlayer.insert({ name: 'eve', team_id: 77 }), /foreign key/i);
        await db.pt_PtTeam.where('t => t.id > 0').executeDelete();
        assert.deepEqual(await db.pt_PtPlayer.asNoTracking().pluck('team_id'), [null, null]);
    });

    test(`[${eng.name}] a foreign key to a derived type points at the table that keeps it`, eng.opts, async () => {
        const { db } = await eng.open([PtPet, PtToy], { setup: (ctx) => ctx.dbset(PtCat, { extends: PtPet }) });
        assert.deepEqual(await foreignKeys(eng, db, 'PtToy'), ['cat_id -> PtPet, SET NULL']);
        const cat = await db.PtCat.insert({ name: 'tom', lives: 9 });
        await db.PtToy.insert({ name: 'ball', cat_id: cat.id });
        await assert.rejects(() => db.PtToy.insert({ name: 'lost', cat_id: 77 }), /foreign key/i);
        await db.PtCat.where('c => c.id > 0').executeDelete();
        assert.deepEqual(await db.PtToy.asNoTracking().pluck('cat_id'), [null]);
    });

    test(`[${eng.name}] a relation may name its class in small letters`, eng.opts, async () => {
        const { db } = await eng.open([PtTeam, PtFan]);
        const team = await db.PtTeam.insert({ name: 'red' });
        await db.PtFan.insert({ name: 'ann', team_id: team.id });
        assert.deepEqual((await foreignKeys(eng, db, 'PtFan')).map(k => k.toLowerCase()), ['team_id -> ptteam, cascade']);
    });

    test(`[${eng.name}] stopCascadeOnDelete() at the parent's list: a migration when it comes, and it stays when the key gets another type`, eng.opts, async (t) => {
        const models = (type, stop) => ({
            PtRoot: `class PtRoot { id(db){db.${type}().primary().auto();} leaves(db){db.hasMany('PtLeaf','root_id')${stop ? '.stopCascadeOnDelete()' : ''};} }`,
            PtLeaf: `class PtLeaf { id(db){db.integer().primary().auto();} Root(db){db.belongsTo('PtRoot','root_id').nullable();} }`,
        });
        const p = await project(t, eng, ['PtLeaf', 'PtRoot'], models('integer', false));
        const keys = () => foreignKeys(eng, p.db, 'PtLeaf');
        const step = async (name, model) => { p.write(model); await p.run(['add-migration', name, 'rowContext']); await p.run(['update-database', 'rowContext']); return keys(); };
        await p.run(['enable-migrations', 'rowContext']);
        assert.deepEqual(await step('First', models('integer', false)), ['root_id -> PtRoot, CASCADE']);
        assert.deepEqual(await step('Stops', models('integer', true)), ['root_id -> PtRoot, SET NULL']);
        assert.deepEqual(await step('Bigger', models('bigint', true)), ['root_id -> PtRoot, SET NULL']);
        assert.match(await p.run(['add-migration', 'Nothing', 'rowContext']), /No changes/);
        await p.run(['update-database-down', 'rowContext']);
        assert.deepEqual(await keys(), ['root_id -> PtRoot, SET NULL']);
        await p.run(['update-database-down', 'rowContext']);
        assert.deepEqual(await keys(), ['root_id -> PtRoot, CASCADE']);
    });

    test(`[${eng.name}] a snapshot of an older version does not say what the parent's list said: that is no change`, eng.opts, async (t) => {
        const models = (stop) => ({
            PtRoot: `class PtRoot { id(db){db.integer().primary().auto();} leaves(db){db.hasMany('PtLeaf','root_id')${stop ? '.stopCascadeOnDelete()' : ''};} }`,
            PtLeaf: "class PtLeaf { id(db){db.integer().primary().auto();} Root(db){db.belongsTo('PtRoot','root_id').nullable();} }",
        });
        const p = await project(t, eng, ['PtLeaf', 'PtRoot'], models(true)), snapshot = path.join(p.folder, 'rowcontext_contextSnapShot.json');
        await p.run(['enable-migrations', 'rowContext']);
        await p.run(['add-migration', 'First', 'rowContext']);
        await p.run(['update-database', 'rowContext']);
        assert.match(p.snapshot(), /"__keptByParents"/);
        fs.writeFileSync(snapshot, JSON.stringify(JSON.parse(p.snapshot()), (name, value) => (name === '__keptByParents' ? undefined : value), 2));
        assert.match(await p.run(['add-migration', 'Nothing', 'rowContext']), /No changes/);
        assert.deepEqual(await foreignKeys(eng, p.db, 'PtLeaf'), ['root_id -> PtRoot, SET NULL']);
    });

    test(`[${eng.name}] a snapshot of an older version: only a key that points at no table is a change`, eng.opts, async (t) => {
        const p = await project(t, eng, ['PtLeaf', 'PtRoot'], {
            PtRoot: 'class PtRoot { id(db){db.integer().primary().auto();} }',
            PtLeaf: "class PtLeaf { id(db){db.integer().primary().auto();} Root(db){db.belongsTo('ptroot','root_id').nullable();} }",
        });
        const context = path.join(p.dir, 'app/models/rowContext.js'), snapshot = path.join(p.folder, 'rowcontext_contextSnapShot.json');
        const older = () => fs.writeFileSync(snapshot, JSON.stringify(JSON.parse(p.snapshot()), (key, value) => (key === 'parentTable' ? undefined : value), 2));
        await p.run(['enable-migrations', 'rowContext']);
        await p.run(['add-migration', 'First', 'rowContext']);
        assert.match(p.snapshot(), /"parentTable": "PtRoot"/);
        older();
        assert.match(await p.run(['add-migration', 'Nothing', 'rowContext']), /No changes/);
        if (eng.name !== 'sqlite') return;

        // SQLite made the table, with a key to a table that is not there: no row went in.
        fs.writeFileSync(path.join(p.dir, 'app/models/PtLeaf.js'), "export default class PtLeaf { id(db){db.integer().primary().auto();} Root(db){db.belongsTo('PtKind','root_id').nullable();} }\n");
        fs.writeFileSync(path.join(p.dir, 'app/models/PtKind.js'), 'export default class PtKind { size(db){db.integer();} }\n');
        fs.writeFileSync(context, fs.readFileSync(context, 'utf8').replace("import PtLeaf", "import PtKind from './PtKind.js';\nimport PtLeaf").replace('this.dbset(PtLeaf);', 'this.dbset(PtLeaf); this.dbset(PtKind, { extends: PtRoot });'));
        for (const file of p.files()) fs.rmSync(path.join(p.folder, file));
        fs.rmSync(snapshot);
        await p.run(['enable-migrations', 'rowContext']);
        await p.run(['add-migration', 'First', 'rowContext']);
        await p.run(['update-database', 'rowContext']);
        await p.db.execute('DROP TABLE PtLeaf');
        await p.db.execute('CREATE TABLE [PtLeaf] ([id] INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, [root_id] INTEGER, CONSTRAINT [fk_PtLeaf_root_id] FOREIGN KEY ([root_id]) REFERENCES [PtKind]([id]) ON DELETE CASCADE)');
        older();
        await p.run(['add-migration', 'Repair', 'rowContext']);
        await p.run(['update-database', 'rowContext']);
        assert.deepEqual(await foreignKeys(eng, p.db, 'PtLeaf'), ['root_id -> PtRoot, CASCADE']);
    });
}

test('with a tablePrefix the seeds of a parent come before those of its children', async () => {
    const [eng] = engines('parent-tables-seeds');
    const { db } = await eng.open([PtTeam], { before: (ctx) => { ctx.tablePrefix = 'pt_'; }, setup: (ctx) => {
        ctx.dbset(PtPlayer).seed({ id: 1, name: 'ann', team_id: 1 });
        ctx.dbset(PtTeam).seed({ id: 1, name: 'red' });
    } });
    assert.deepEqual(Object.keys(db.getOrderedSeedData()), ['pt_PtTeam', 'pt_PtPlayer']);
});

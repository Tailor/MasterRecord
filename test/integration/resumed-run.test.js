/**
 * A run of migrations that stops halfway, and goes on after the classes changed.
 *
 * createTable() makes a table as its class is that day, so the migrations that were there leave it alone. One
 * that is written after that changes it as any other table: what the class said then is not what it says now.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engines } from './tables.js';
import { project } from './migrationProject.js';

const key = 'id(db){db.integer().primary().auto();}';
const models = (made, more) => ({ RrOld: `class RrOld { ${key} ${more ? 'more(db){db.string(20).nullable();}' : ''} }`, RrNew: `class RrNew { ${key} ${made} }` });

for (const eng of engines('resumed-run')) {
    const q = eng.quote;
    /** RrNew is made, and the migration after that fails; then the class changes, and all is well again. */
    const resumed = async (t, before, after, byHand) => {
        const p = await project(t, eng, ['RrNew', 'RrOld', '_masterrecord_migrations_run'], models('', false));
        const edit = (change) => { const file = path.join(p.folder, p.files().at(-1)); fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8'))); };
        const add = async (name, model) => { p.write(model); await p.run(['add-migration', name, 'rowContext']); };
        await p.run(['enable-migrations', 'rowContext']);
        await add('Table', models(before, false));
        await add('Fails', models(before, true));
        edit((text) => text.replace(/(async up\(table\)\s*\{)/, "$1 throw new Error('not yet');"));
        assert.match(await p.run(['update-database', 'rowContext'], { fails: true }), /not yet/);
        edit((text) => text.replace("throw new Error('not yet');", ''));
        await add('Later', models(after, true));
        if (byHand) edit((text) => text.replace(/(async up\(table\)\s*\{)[\s\S]*?(\n\s*\}\s*\n\s*async down)/, `$1 await this.init(table); ${byHand}$2`));
        await p.run(['update-database', 'rowContext']);
        assert.equal(await p.db._SQLEngine.tableExists('_masterrecord_migrations_run'), false, 'nothing is left to come');
        assert.match(await p.run(['add-migration', 'Nothing', 'rowContext']), /No changes/);
        return p.db;
    };

    test(`[${eng.name}] a column that is no longer unique, and has no default any more`, eng.opts, async (t) => {
        const db = await resumed(t, "code(db){db.string(20).nullable().unique().default('x');} n(db){db.integer().nullable();}", 'code(db){db.string(20).nullable();} n(db){db.integer().nullable();}');
        for (const code of ["'a'", "'a'"]) await db.execute(`INSERT INTO ${q('RrNew')} (code, n) VALUES (${code}, 1)`);
        await db.execute(`INSERT INTO ${q('RrNew')} (n) VALUES (2)`);
        assert.deepEqual((await db.query(`SELECT code FROM ${q('RrNew')} ORDER BY id`)).map(r => r.code), ['a', 'a', null]);
    });

    test(`[${eng.name}] a column goes, and another gets its name`, eng.opts, async (t) => {
        const db = await resumed(t, 'a(db){db.string(20).notNullable();} b(db){db.string(20).nullable();}', 'b(db){db.string(20).notNullable();}',
            "await this.dropColumn({ tableName: 'RrNew', name: 'b' }); await this.renameColumn({ tableName: 'RrNew', name: 'a', newName: 'b' });");
        await db.execute(`INSERT INTO ${q('RrNew')} (b) VALUES ('was a')`);
        await assert.rejects(db.execute(`INSERT INTO ${q('RrNew')} (b) VALUES (NULL)`), /null/i);
        assert.deepEqual((await db._SQLEngine.getTableInfo('RrNew')).map(c => c.name).sort(), ['b', 'id']);
    });
}

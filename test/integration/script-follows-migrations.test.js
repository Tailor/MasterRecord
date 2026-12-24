/**
 * The SQL that `script` writes for several migrations is what they do when they
 * are run one after the other, and writing it changes nothing.
 *
 * Until 1.56.0 a migration was compared with the tables of the database, and
 * what it did outside the schema methods (`this.context.query()`, saves through
 * the model, a guard on MySQL, dropNotNull() on SQLite) was really done.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { context, engines } from './tables.js';
import schema from '../../Migrations/schema.js';
import Migrator from '../../Migrations/Migrator.js';
import MigrationsAssembly from '../../Migrations/MigrationsAssembly.js';
import { statementText } from '../../Migrations/plannedSchema.js';

const here = path.dirname(fileURLToPath(import.meta.url));
class SfRoom {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(80); }
    size(db) { db.integer().default(3); }
}
class SfDesk {
    id(db) { db.integer().primary(); }
    label(db) { db.string(80); }
    Room(db) { db.belongsTo('SfRoom', 'room_id').nullable(); }
}
const TABLES = ['SfDesk', 'SfSpace', 'SfRoom', '_masterrecord_migrations'];
const id = { name: 'id', type: 'integer', primary: true, auto: true, nullable: false };
const text = (name, more = {}) => ({ name, type: 'string', maxLength: 80, nullable: false, ...more });

/** Steps that each depend on what the steps before them left. */
const steps = (eng) => {
    const q = eng.quote;
    return [
        class extends schema {
            async up() {
                await this.createTable({ __name: 'SfRoom', id, name: text('name'), old: text('old', { nullable: true }), note: text('note') });
                await this.createIndex({ tableName: 'SfRoom', columnName: 'old', indexName: 'ix_sf_old' });
                await this.createCompositeIndex({ tableName: 'SfRoom', indexName: 'ix_sf_note', columns: [{ column: 'note', lower: true }, 'name'] });
                await this.seed('SfRoom', [{ name: "it's; -- a\n name?", note: 'n' }]);
            }
            async down() { await this.dropTable({ __name: 'SfRoom' }); }
        },
        class extends schema {
            async up() {
                await this.renameColumn({ tableName: 'SfRoom', name: 'note', newName: 'remark' });
                if (!this.context.isMySQL) await this.dropColumn({ tableName: 'SfRoom', name: 'old' });
                await this.addColumn({ tableName: 'SfRoom', name: 'size', type: 'integer', nullable: false, default: 3 });
                await this.addColumn({ tableName: 'SfRoom', name: 'size', type: 'integer', nullable: false, default: 3 });
                await this.dropNotNull({ tableName: 'SfRoom', name: 'remark' });
                await this.dropColumn({ tableName: 'SfRoom', name: 'never_there' });
                await this.context.execute(`UPDATE ${q('SfRoom')} SET ${q('remark')} = ${this.context.isPostgres ? '$1' : '?'} WHERE ${q('size')} > ${this.context.isPostgres ? '$2' : '?'}`, ["o'k ?", -1]);
            }
            async down() { await this.dropColumn({ tableName: 'SfRoom', name: 'size' }); }
        },
        class extends schema {
            async up() {
                await this.createTable({ __name: 'SfDesk', id: { ...id, auto: false }, label: text('label'), room_id: { name: 'room_id', type: 'integer', nullable: true, relationshipType: 'belongsTo', foreignTable: 'SfRoom', foreignKey: 'room_id' } });
                await this.createGuard({ tableName: 'SfDesk', name: 'sf_guard', on: ['delete'], refuseWhen: true, message: 'no' });
                assert.deepEqual(await this.context.SfDesk.toList(), []);
                assert.equal(await this.context.SfDesk.count(), 0);
                assert.deepEqual(await this.context.query(`SELECT * FROM ${q('SfDesk')}`), []);
                assert.equal(await this.context.database.tableExists('SfDesk'), true);
                assert.ok((await this.context.database.listTables()).includes('SfDesk'));
                assert.deepEqual((await this.context.database.getColumns('SfRoom')).filter(c => c.name === 'size' || c.name === 'remark').map(c => [c.name, c.nullable]), [['remark', true], ['size', false]]);
                await this.context.SfDesk.insert({ id: 7, label: 'desk' });
                await this.context.SfDesk.where('d => d.id == $$', 7).executeUpdate({ label: 'desk 7' });
            }
            async down() { await this.dropTable({ __name: 'SfDesk' }); }
        },
        class extends schema {
            async up() {
                await this.renameTable({ tableName: 'SfRoom', newName: 'SfSpace' });
                assert.equal(await this.context.database.tableExists('SfRoom'), false);
                await this.createIndex({ tableName: 'SfSpace', columnName: 'name', indexName: 'ix_sf_name' });
                assert.ok((await this.context.database.listIndexes('SfSpace')).some(i => i.name === 'ix_sf_name'));
                // MySQL: a foreign key that the script made needs an index before its last one goes.
                await this.createIndex({ tableName: 'SfDesk', columnName: 'room_id', indexName: 'ix_sf_room' });
                for (let i = 0; i < 2; i++) await this.dropIndex({ tableName: 'SfDesk', columnName: 'room_id', indexName: 'ix_sf_room' });
                assert.ok((await this.context.database.listIndexes('SfDesk')).every(i => i.name !== 'ix_sf_room'));
            }
            async down() { await this.renameTable({ tableName: 'SfSpace', newName: 'SfRoom' }); }
        },
    ];
};

/** The script as a list of statements: one a line, but for a text that goes on. */
const statements = (sql) => sql.split(/;\n/).map(s => s.split('\n').filter(l => !/^-- (Migration|generated)/.test(l)).join('\n').trim()).filter(Boolean);

for (const eng of engines('script-follows')) {
    const drop = async (db) => {
        for (const name of TABLES) await db.execute(`DROP TABLE IF EXISTS ${eng.quote(name)}`);
        if (eng.name === 'postgres') await db.execute('DROP FUNCTION IF EXISTS "sf_guard"() CASCADE');
    };
    const start = async (t) => {
        const settings = eng.target();
        class SfContext extends context { constructor() { super(); this.env({ ...settings }); this.dbset(SfRoom); this.dbset(SfDesk); } }
        const db = new SfContext();
        await db._ensureReady();
        await drop(db);
        t.after(() => drop(db));
        const migrations = steps(eng);
        const files = migrations.map((_, i) => path.join(here, `${1700000000001 + i}_Step${i + 1}_migration.js`));
        const migrator = new Migrator({
            context: db, contextCtor: SfContext, tableObj: {}, migrationsAssembly: new MigrationsAssembly({ files }),
            historyRepository: db.database.historyRepository, databaseCreator: db.database.databaseCreator,
            loadMigration: async (file) => migrations[files.indexOf(file)],
        });
        return { db, migrator, migrations };
    };
    const shape = async (db) => {
        const out = {};
        for (const table of await db.database.listTables()) if (TABLES.includes(table)) out[table] = {
            columns: (await db.database.getColumns(table)).sort((a, b) => a.name.localeCompare(b.name)),
            indexes: (await db.database.listIndexes(table)).map(i => [i.name, i.columns.join()]),
        };
        for (const table of ['SfSpace', 'SfDesk']) out[`rows of ${table}`] = await db.query(`SELECT * FROM ${eng.quote(table)}`);
        return out;
    };
    // MySQL takes a trigger over the text protocol only.
    const runScript = async (db, sql) => { for (const s of statements(sql)) await (eng.name === 'mysql' ? db._SQLEngine._executeUnprepared(s) : db.execute(s)); };

    test(`[${eng.name}] a script for an empty database makes what the migrations make`, eng.opts, async (t) => {
        const { db, migrator } = await start(t);
        const { sql } = await migrator.generateScript();
        assert.deepEqual((await db.database.listTables()).filter(n => TABLES.includes(n)), [], 'nothing was run');
        await runScript(db, sql);
        const scripted = await shape(db);
        await drop(db);
        await migrator.migrate();
        assert.deepEqual(scripted, await shape(db));
        assert.equal(scripted['rows of SfSpace'][0].name, "it's; -- a\n name?");
        assert.equal(scripted['rows of SfSpace'][0].remark, "o'k ?");
        assert.deepEqual(scripted['rows of SfDesk'], [{ id: 7, label: 'desk 7', room_id: null }]);
    });

    test(`[${eng.name}] a script goes on from what the database has, and leaves it alone`, eng.opts, async (t) => {
        const { db, migrator } = await start(t);
        await migrator.migrate('Step1');
        const before = [await db.database.getColumns('SfRoom'), await db.query(`SELECT * FROM ${eng.quote('SfRoom')}`)];
        const { sql, migrationsToApply } = await migrator.generateScript(null, null, { appliedMigrations: await db.database.getAppliedMigrations() });
        assert.equal(migrationsToApply.length, 3);
        assert.deepEqual([await db.database.getColumns('SfRoom'), await db.query(`SELECT * FROM ${eng.quote('SfRoom')}`)], before);
        await runScript(db, sql);
        const scripted = await shape(db);
        await drop(db);
        await migrator.migrate();
        assert.deepEqual(scripted, await shape(db));
    });

    test(`[${eng.name}] a row whose key the database gives cannot be put in a script`, eng.opts, async (t) => {
        const { db, migrator, migrations } = await start(t);
        migrations[1].prototype.up = async function () { this.context.SfRoom.add({ name: 'x' }); await this.context.saveChanges(); };
        await assert.rejects(() => migrator.generateScript(), /Step2_migration\.js' cannot be written as a script: .*this\.seed\(\)/);
        assert.deepEqual((await db.database.listTables()).filter(n => TABLES.includes(n)), []);
    });
}

test('statementText() puts the values in their places', () => {
    assert.equal(statementText("SELECT ?, '?', \"?\" -- ?\n , ?", [1, null], 'sqlite'), "SELECT 1, '?', \"?\" , NULL;");
    assert.equal(statementText('SELECT $2, $1, ARRAY[$1]', ['a', true], 'postgres'), "SELECT TRUE, 'a', ARRAY['a'];");
    assert.equal(statementText('SELECT ?', ["a\\'"], 'mysql'), "SELECT 'a\\\\''';");
    assert.equal(statementText('SELECT ?, ?', [Buffer.from([1, 255]), 5n], 'sqlite'), "SELECT X'01ff', 5;");
    assert.equal(statementText('DO $x$ BEGIN\n  a;\nEND $x$;', [], 'postgres'), 'DO $x$ BEGIN\n  a;\nEND $x$;');
    assert.match(statementText('SELECT ?', [{ a: 1 }], 'sqlite'), /^SELECT \?; -- params: /);
});

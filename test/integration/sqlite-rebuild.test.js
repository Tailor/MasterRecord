/**
 * SQLite: a table that is made again keeps all that belongs to it.
 *
 * ALTER TABLE cannot give a column another type, nor add one whose default is an expression, so
 * the table is made again. Until 1.60.1 its indexes and triggers were gone after that, and other
 * tables, triggers and views named the table that the rebuild had dropped.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { engines } from './tables.js';
import { withColumn } from '../../Migrations/sqliteRebuild.js';
import { columnChanges } from '../../Migrations/columnChanges.js';
import { PlannedSchema, planOn } from '../../Migrations/plannedSchema.js';

const [sqlite] = engines('sqlite-rebuild');

class RbShelf {
    id(db) { db.integer().primary().auto(); }
    code(db) { db.string(20).nullable(); }
    n(db) { db.string(20).nullable(); }
    Parent(db) { db.belongsTo('RbShelf', 'parent_id').nullable(); }
}
class RbBook {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(40).nullable(); }
    Shelf(db) { db.belongsTo('RbShelf', 'shelf_id'); }
}
const TO_TEXT = { tableName: 'RbShelf', name: 'n', type: 'string', typeSize: 20, nullable: true };

/** The shelf as it was before `n` became a text, with all that can belong to a table. */
async function shelves(extra = '') {
    const { db, migration } = await sqlite.open([RbShelf, RbBook]);
    const raw = db._SQLEngine.db;
    raw.pragma('foreign_keys = OFF');
    raw.exec(`DROP TABLE RbShelf;
        CREATE TABLE RbShelf (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, n INTEGER, parent_id INTEGER REFERENCES RbShelf(id)${extra});
        INSERT INTO RbShelf (id, code, n) VALUES (1, 'A', 5), (2, 'b', 6), (9, 'gone', 7);
        INSERT INTO RbBook (title, shelf_id) VALUES ('one', 1);
        DELETE FROM RbShelf WHERE id = 9;
        CREATE UNIQUE INDEX ux_code ON RbShelf(lower(code));
        CREATE INDEX ix_order ON RbShelf(n DESC, code COLLATE NOCASE) WHERE code IS NOT NULL;
        CREATE VIEW RbView AS SELECT code FROM RbShelf;`);
    raw.pragma('foreign_keys = ON');
    await migration.createGuard({ tableName: 'RbShelf', name: 'rb_own', on: ['insert'], refuseWhen: { column: 'code', equals: 'no' }, message: 'not this code' });
    await migration.createGuard({ tableName: 'RbBook', name: 'rb_other', on: ['insert'], refuseWhen: { all: [{ exists: { tableName: 'RbShelf', match: { id: 'shelf_id' } } }, { column: 'title', equals: 'full' }] }, message: 'this shelf is full' });
    await migration.createFullTextIndex({ tableName: 'RbShelf', columns: ['code'] });
    await migration.rebuildFullTextIndex({ tableName: 'RbShelf', columns: ['code'] });
    const belongs = () => raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name <> 'RbShelf' AND sql IS NOT NULL ORDER BY type, name").all();
    return { db, migration, raw, belongs };
}

/** What SQLite does with the shelf when all is well. */
function works(raw) {
    assert.deepEqual(raw.prepare('SELECT id, code FROM RbShelf ORDER BY id').all(), [{ id: 1, code: 'A' }, { id: 2, code: 'b' }]);
    assert.throws(() => raw.exec("INSERT INTO RbShelf (code) VALUES ('a')"), /UNIQUE/, 'the index over an expression');
    assert.throws(() => raw.exec("INSERT INTO RbShelf (code) VALUES ('no')"), /not this code/, 'a trigger of the table');
    assert.throws(() => raw.exec("INSERT INTO RbBook (title, shelf_id) VALUES ('full', 2)"), /this shelf is full/, 'a trigger of another table that looks at this one');
    assert.throws(() => raw.exec('INSERT INTO RbBook (shelf_id) VALUES (99)'), /FOREIGN KEY/, 'a foreign key to the table');
    raw.exec("INSERT INTO RbBook (title, shelf_id) VALUES ('two', 1)");
    assert.equal(raw.prepare("INSERT INTO RbShelf (code, parent_id) VALUES ('Blue', 1)").run().lastInsertRowid, 10, 'the number of a deleted row is not given out again');
    assert.deepEqual(raw.prepare('SELECT code FROM RbView').all().length, 3, 'a view');
    assert.deepEqual(raw.prepare("SELECT rowid FROM RbShelf_fts WHERE RbShelf_fts MATCH 'blue OR a' ORDER BY rowid").all(), [{ rowid: 1 }, { rowid: 10 }], 'the full-text index hears of a new row');
    raw.exec('DELETE FROM RbShelf WHERE id = 10');
    assert.equal(raw.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(raw.pragma('foreign_key_check'), []);
    assert.deepEqual([raw.pragma('foreign_keys', { simple: true }), raw.pragma('legacy_alter_table', { simple: true })], [1, 0]);
}

test('a column gets another type: indexes, triggers, views, foreign keys and numbers stay', async () => {
    const { migration, raw, belongs } = await shelves();
    const before = belongs();
    await migration.alterColumn(TO_TEXT);
    assert.equal(raw.prepare("SELECT typeof(n) AS t FROM RbShelf").get().t, 'text');
    assert.deepEqual(belongs(), before);
    works(raw);
});

test('a column with an expression as its default comes to a table with rows: the same, and no trigger sees it', async () => {
    const { migration, raw, belongs } = await shelves(', CHECK (n > 0)');
    raw.exec("CREATE TRIGGER rb_never BEFORE UPDATE ON RbShelf BEGIN SELECT RAISE(ABORT, 'nobody changes a shelf'); END");
    const before = belongs();
    const made = { tableName: 'RbShelf', name: 'made', type: 'datetime', defaultSql: 'CURRENT_TIMESTAMP' };
    for (let i = 0; i < 2; i++) await migration.addColumn(made);            // twice, as after a failed run
    await migration.addColumn({ tableName: 'RbShelf', name: 'twice', type: 'integer', nullable: true, computedSql: 'n * 2', computedStored: true });
    await migration.addColumn({ tableName: 'RbShelf', name: 'half', type: 'integer', nullable: true, computedSql: 'n / 2', computedStored: false });
    assert.deepEqual(belongs(), before);
    const rows = raw.prepare('SELECT made, twice, half FROM RbShelf ORDER BY id').all();
    assert.deepEqual(rows.map(r => [/^\d{4}-/.test(r.made), r.twice, r.half]), [[true, 10, 2], [true, 12, 3]]);
    assert.throws(() => raw.exec('INSERT INTO RbShelf (n) VALUES (-1)'), /CHECK/, 'a rule in the text of the table');
    works(raw);
});

test('when it cannot be done, nothing has changed', async () => {
    const { db, migration, raw, belongs } = await shelves();
    // A required column: its empty values become '', which a unique index has once.
    raw.exec('CREATE UNIQUE INDEX ux_n ON RbShelf(n); UPDATE RbShelf SET n = NULL');
    const entity = db.__entities.find(e => e.__name === 'RbShelf');
    const before = belongs(), text = raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'RbShelf'").get().sql;
    const n = entity.n;
    entity.n = { ...n, nullable: false };
    try { await assert.rejects(migration.syncTable({ ...entity }), /UNIQUE/); } finally { entity.n = n; }
    assert.deepEqual(belongs(), before);
    assert.equal(raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'RbShelf'").get().sql, text);
    works(raw);
});

test('inside a transaction SQLite holds on to the foreign keys: a table that others point at is refused', async () => {
    const { db, migration, raw, belongs } = await shelves();
    const before = belongs();
    await db.transaction(async () => { migration.context = db; await assert.rejects(migration.alterColumn(TO_TEXT), /would delete the rows of 'RbBook'/); });
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM RbBook').get().n, 1);
    assert.deepEqual(belongs(), before);
    works(raw);
});

test('alterColumn() and syncTable() leave a column that the class does not have; when it is dropped, its indexes and triggers go along', async () => {
    const { db, migration, raw, belongs } = await shelves(', old TEXT');
    const before = belongs();
    raw.exec(`CREATE INDEX ix_old ON RbShelf(code, old); CREATE INDEX ix_where ON RbShelf(code) WHERE old IS NOT NULL;
        CREATE TRIGGER t_old AFTER UPDATE OF old ON RbShelf BEGIN SELECT 1; END; CREATE TRIGGER t_new AFTER INSERT ON RbShelf WHEN NEW.old = 'x' BEGIN SELECT 1; END; UPDATE RbShelf SET old = 'kept'`);
    const all = belongs();
    await migration.alterColumn(TO_TEXT);
    assert.deepEqual([belongs(), raw.prepare('SELECT old FROM RbShelf').pluck().all()], [all, ['kept', 'kept']]);
    await migration.alterColumn({ tableName: 'RbShelf', name: 'n', type: 'integer', nullable: true });
    await migration.syncTable(db.__entities.find(e => e.__name === 'RbShelf'));
    assert.deepEqual([belongs(), raw.prepare('SELECT old FROM RbShelf').pluck().all()], [all, ['kept', 'kept']]);
    raw.exec('DROP TRIGGER t_old; DROP TRIGGER t_new');
    await migration.dropColumn({ tableName: 'RbShelf', name: 'old' });
    assert.deepEqual(belongs(), before);
    works(raw);
});

test('a script does the same, also for what it made or renamed itself', async () => {
    const { db, migration, raw, belongs } = await shelves();
    raw.exec('ALTER TABLE RbShelf RENAME TO RbRack; ALTER TABLE RbRack RENAME COLUMN code TO label');
    const statements = [];
    const plan = new PlannedSchema(db);
    migration.context = db;
    const restore = planOn(db, plan, (sql) => statements.push(sql));
    try {
        await migration.renameTable({ tableName: 'RbRack', newName: 'RbShelf' });
        await migration.renameColumn({ tableName: 'RbShelf', name: 'label', newName: 'code' });
        await migration.createIndex({ tableName: 'RbShelf', columnName: 'n', indexName: 'ix_n' });
        await migration.alterColumn(TO_TEXT);
        await migration.addColumn({ tableName: 'RbShelf', name: 'made', type: 'datetime', defaultSql: 'CURRENT_TIMESTAMP' });
        await plan.settled();
    } finally { restore(); }
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name = 'RbRack'").get().n, 1, 'a script changes nothing');
    for (const sql of statements) raw.exec(sql);
    assert.ok(belongs().some(o => o.name === 'ix_n'));
    assert.deepEqual(belongs().filter(o => o.type === 'trigger').map(o => o.name), ['RbShelf_ad', 'RbShelf_ai', 'RbShelf_au', 'rb_other_insert', 'rb_own_insert']);
    assert.match(raw.prepare('SELECT made FROM RbShelf').get().made, /^\d{4}-/);
    works(raw);
});

test('a script that cannot follow a statement about the table says so', async () => {
    const { db, migration, raw } = await shelves();
    raw.function('own', { deterministic: true }, (v) => v);
    raw.exec('CREATE INDEX ix_own ON RbShelf(own(code))');
    migration.context = db;
    const restore = planOn(db, new PlannedSchema(db), () => {});
    try { await assert.rejects(migration.alterColumn(TO_TEXT), /'RbShelf' has to be made again.*ix_own.*update-database/); } finally { restore(); }
});

test('the guide repairs what a rebuild of an older version left behind', async () => {
    const { raw } = await shelves();
    const lost = () => raw.prepare("SELECT name FROM sqlite_schema WHERE sql LIKE '%_temp_alter_column_update%' ORDER BY name").all().map(r => r.name);
    // As 1.60.1 did it: what names the shelf follows it to its other name, and that table goes.
    const { sql } = raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'RbShelf'").get();
    raw.pragma('foreign_keys = OFF');
    raw.exec(`ALTER TABLE RbShelf RENAME TO _temp_alter_column_update; ${sql}; INSERT INTO RbShelf SELECT * FROM _temp_alter_column_update; DROP TABLE _temp_alter_column_update`);
    raw.pragma('foreign_keys = ON');
    assert.deepEqual(lost(), ['RbBook', 'RbView', 'rb_other_insert']);
    assert.throws(() => raw.exec("INSERT INTO RbBook (title, shelf_id) VALUES ('two', 1)"), /no such table: main._temp_alter_column_update/);

    const guide = fs.readFileSync(new URL('../../docs/MIGRATIONS_GUIDE.md', import.meta.url), 'utf8');
    const [, repair] = guide.match(/```sql\n(BEGIN;\nPRAGMA legacy_alter_table = ON;[\s\S]*?COMMIT;)\n```/);
    raw.exec(repair.replaceAll('"Order"', '"RbShelf"'));
    assert.deepEqual(lost(), []);
    raw.exec("INSERT INTO RbBook (title, shelf_id) VALUES ('two', 1)");
    assert.throws(() => raw.exec("INSERT INTO RbBook (title, shelf_id) VALUES ('full', 2)"), /this shelf is full/);
    assert.throws(() => raw.exec('INSERT INTO RbBook (shelf_id) VALUES (99)'), /FOREIGN KEY/);
    assert.deepEqual(raw.prepare('SELECT code FROM RbView').all(), [{ code: 'A' }, { code: 'b' }]);
});

test('one more column in the text of a table', () => {
    for (const [sql, want] of [
        ['CREATE TABLE T (a INTEGER)', 'CREATE TABLE T (a INTEGER, x TEXT)'],
        ['CREATE TABLE "T" (a INTEGER, "check" TEXT DEFAULT \')\' -- the last, one\n, CONSTRAINT c CHECK (a > 0), UNIQUE (a)) STRICT', 'CREATE TABLE "T" (a INTEGER, "check" TEXT DEFAULT \')\', x TEXT -- the last, one\n, CONSTRAINT c CHECK (a > 0), UNIQUE (a)) STRICT'],
        ['CREATE TABLE T (a INTEGER, b TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID', 'CREATE TABLE T (a INTEGER, b TEXT, x TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID'],
    ]) assert.equal(withColumn(sql, 'x TEXT'), want);
});

test('alterColumn() changes what it is told and leaves the rest of the column', async () => {
    const { migration, raw } = await shelves(", u INTEGER CONSTRAINT ck_u CHECK (u > 0) UNIQUE DEFAULT NULL COLLATE NOCASE REFERENCES RbShelf(id) ON DELETE SET NULL, key TEXT NOT NULL DEFAULT 'a, b'");
    const text = () => raw.prepare("SELECT sql FROM sqlite_schema WHERE name = 'RbShelf'").pluck().get();
    await migration.alterColumn({ tableName: 'RbShelf', name: 'u', type: 'string', nullable: true });
    assert.match(text(), /\[u\] TEXT CONSTRAINT ck_u CHECK \(u > 0\) UNIQUE COLLATE NOCASE REFERENCES RbShelf\(id\) ON DELETE SET NULL, key TEXT NOT NULL DEFAULT 'a, b'\)$/);
    await migration.alterColumn({ tableName: 'RbShelf', name: 'u', type: 'string', nullable: true, unique: false });
    assert.match(text(), /\[u\] TEXT CONSTRAINT ck_u CHECK \(u > 0\) COLLATE NOCASE REFERENCES/);
    // The key is one still, and a column called key is a column.
    await migration.alterColumn({ tableName: 'RbShelf', name: 'id', type: 'bigint', nullable: false });
    assert.match(text(), /\[id\] \w+ NOT NULL PRIMARY KEY AUTOINCREMENT,/);
    await migration.alterColumn({ tableName: 'RbShelf', name: 'key', type: 'integer', nullable: false, default: 3 });
    assert.match(text(), /, \[key\] INTEGER NOT NULL DEFAULT 3\)$/);
    const before = text();
    await migration.alterColumn({ tableName: 'RbShelf', name: 'key', type: 'integer', nullable: false, default: 3 });
    assert.equal(text(), before);
    await assert.rejects(migration.alterColumn({ tableName: 'RbShelf', name: 'kye', type: 'integer', nullable: true }), /has no column 'kye'/);
});

test('what an up() does to columns, and the rules it drops', () => {
    class Example {
        async up(table) {
            await this.init(table);
            // await this.dropColumn({ tableName: 'T', name: 'commented' });
            /* await this.dropColumn({ tableName: 'T', name: 'commented' }); */
            await this.dropColumn({"tableName":"T","name":"generated","type":"json","default":"{\"a\": 1}, name: 'x'","nullable":true});
            await this.dropColumn({ tableName: 'T', name: 'by_hand' });
            await this.renameColumn({"tableName":"T","name":"nick","newName":"label"});
            await this.renameColumn({ tableName: 'T', name: 'nick', newName: table.now });
            await this.dropCheck({"tableName":"T","name":"n","check":"n > 0 AND s <> 'a\"}'","checkName":"ck_n"});
            await this.dropCheck({ tableName: 'T', name: 'n', check: 'n > 0' });
            await this.dropColumn({
                name: "other",  // https://example.com
                tableName: "U",
            });
            for (const name of ['a', 'b']) await this.dropColumn({ tableName: 'T', name });
            await this.dropColumn(table.old);
            await this.addColumn({ tableName: 'T', name: 'added', type: 'text' });
            await this.context.execute("this.dropColumn({ tableName: 'T', name: 'in_a_text' })");
        }
    }
    assert.deepEqual(columnChanges(Example.prototype.up), [
        { call: 'dropColumn', tableName: 'T', name: 'generated' }, { call: 'dropColumn', tableName: 'T', name: 'by_hand' }, { call: 'renameColumn', tableName: 'T', name: 'nick', newName: 'label' },
        { call: 'dropCheck', tableName: 'T', check: `n > 0 AND s <> 'a"}'`, checkName: 'ck_n' }, { call: 'dropCheck', tableName: 'T', check: 'n > 0', checkName: undefined }, { call: 'dropColumn', tableName: 'U', name: 'other' },
    ]);
    assert.deepEqual(columnChanges(undefined), []);
});

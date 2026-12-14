/**
 * schema.dropNotNull(): make a column optional in place, on every engine.
 *
 * SQLite always runs (both ways: the native ALTER COLUMN … DROP NOT NULL and
 * the writable_schema edit older SQLite libraries need); MySQL and PostgreSQL
 * run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 *
 * The table holds what a real legacy table holds: NOT NULL columns no model
 * declares, another undeclared column, a child table whose rows go with the
 * parent (ON DELETE CASCADE), an index and a trigger. After dropNotNull the
 * column accepts NULL and nothing else moved: rows, child rows, indexes,
 * triggers, types, defaults and every other column's nullability.
 *
 * The schema instance is used the way a script or test uses it (init({}),
 * no migration runner).
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';
import schema from '../../Migrations/schema.js';
import { sqliteCreateWithoutNotNull, mysqlDefinitionWithNull } from '../../Migrations/dropNotNull.js';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());
process.env.MR_SILENT_MIGRATIONS = 'true';

// The model knows only id and name: the legacy columns are undeclared.
class DnParent {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-dropnotnull-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', label: 'sqlite (native ALTER)', method: 'alter', envVar: null },
    { name: 'sqlite', label: 'sqlite (writable_schema edit)', method: 'schema-edit', envVar: null },
    { name: 'mysql', label: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', label: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

let seq = 0;
async function fresh(eng) {
    const tag = `${eng.name}_${++seq}`;
    const master = `dropnn_${tag}`;
    const ctxName = `DropNNCtx_${tag}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    let target = eng.target;
    if (eng.name === 'sqlite') {
        target = { type: 'better-sqlite3', connection: path.join(root, `sqlite_${tag}`) + path.sep };
        fs.mkdirSync(target.connection, { recursive: true });
    }
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(DnParent); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    return { ctx, Cls };
}

/** Engine-specific raw SQL for the fixture (tests only — the library runs none of this). */
function sqlFor(eng, ctx) {
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const run = async (s) => {
        if (eng.name === 'sqlite') return ctx._SQLEngine.db.prepare(s).run();
        if (eng.name === 'mysql') return ctx._SQLEngine.pool.query(s);   // CREATE TRIGGER is not a prepared statement
        return ctx.query(s);
    };
    const rows = async (s, p = []) => {
        if (eng.name === 'sqlite') return ctx._SQLEngine.db.prepare(s).all(...p);
        return ctx.query(s, p);
    };
    return { q, run, rows };
}

async function build(eng, ctx) {
    const { q, run } = sqlFor(eng, ctx);
    for (const t of ['DnLog', 'DnChild', 'DnParent']) await run(`DROP TABLE IF EXISTS ${q(t)}`);
    if (eng.name === 'postgres') await run('DROP FUNCTION IF EXISTS dn_log_insert() CASCADE');
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const charset = eng.name === 'mysql' ? ' CHARACTER SET latin1 COLLATE latin1_bin' : '';
    const comment = eng.name === 'mysql' ? ` COMMENT 'legacy, was NOT NULL'` : '';
    await run(`CREATE TABLE ${q('DnParent')} (${q('id')} ${pk}, ${q('name')} VARCHAR(100) NOT NULL, `
        + `${q('client_secret_hash')} VARCHAR(120)${charset} NOT NULL${comment}, `
        + `${q('client_secret_salt')} VARCHAR(64) NOT NULL DEFAULT 'salt, NOT NULL', `
        + `${q('legacy_note')} VARCHAR(50) NULL DEFAULT 'note')`);
    await run(`CREATE TABLE ${q('DnChild')} (${q('id')} ${pk}, ${q('parent_id')} INTEGER NOT NULL, `
        + `FOREIGN KEY (${q('parent_id')}) REFERENCES ${q('DnParent')} (${q('id')}) ON DELETE CASCADE)`);
    await run(`CREATE TABLE ${q('DnLog')} (${q('parent_id')} INTEGER)`);
    await run(`CREATE INDEX ${q('ix_dnparent_secret')} ON ${q('DnParent')} (${q('client_secret_hash')})`);
    if (eng.name === 'sqlite') {
        await run(`CREATE TRIGGER dn_log AFTER INSERT ON "DnParent" BEGIN INSERT INTO "DnLog" VALUES (new.id); END`);
    } else if (eng.name === 'mysql') {
        await run('CREATE TRIGGER `dn_log` AFTER INSERT ON `DnParent` FOR EACH ROW INSERT INTO `DnLog` VALUES (NEW.id)');
    } else {
        await run(`CREATE FUNCTION dn_log_insert() RETURNS trigger AS $$ BEGIN INSERT INTO "DnLog" VALUES (NEW.id); RETURN NEW; END $$ LANGUAGE plpgsql`);
        await run(`CREATE TRIGGER dn_log AFTER INSERT ON "DnParent" FOR EACH ROW EXECUTE FUNCTION dn_log_insert()`);
    }
    for (const [name, hash, salt] of [['one', 'hash-1', 'salt-1'], ['two', 'hash-2', 'salt-2']]) {
        await run(`INSERT INTO ${q('DnParent')} (${q('name')}, ${q('client_secret_hash')}, ${q('client_secret_salt')}) VALUES ('${name}', '${hash}', '${salt}')`);
    }
    await run(`INSERT INTO ${q('DnChild')} (${q('parent_id')}) VALUES (1)`);
    await run(`INSERT INTO ${q('DnChild')} (${q('parent_id')}) VALUES (2)`);
}

/** Everything dropNotNull must leave alone, read from the live database. */
async function snapshot(eng, ctx) {
    const { q, rows } = sqlFor(eng, ctx);
    const out = {
        parents: await rows(`SELECT * FROM ${q('DnParent')} ORDER BY ${q('id')}`),
        children: await rows(`SELECT * FROM ${q('DnChild')} ORDER BY ${q('id')}`),
        log: await rows(`SELECT COUNT(*) AS n FROM ${q('DnLog')}`),
    };
    if (eng.name === 'sqlite') {
        out.columns = (await rows(`PRAGMA table_xinfo("DnParent")`)).map(c => ({ name: c.name, type: c.type, dflt: c.dflt_value, notnull: c.notnull, pk: c.pk }));
        out.objects = await rows(`SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') OR name <> 'DnParent' ORDER BY type, name`);
    } else if (eng.name === 'mysql') {
        out.columns = await rows(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, COLUMN_DEFAULT AS dflt, IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS coll, COLUMN_COMMENT AS comment, EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'DnParent' ORDER BY ORDINAL_POSITION`);
        out.indexes = await rows(`SELECT INDEX_NAME AS name, COLUMN_NAME AS col, NON_UNIQUE AS nu, SEQ_IN_INDEX AS seq FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('DnParent', 'DnChild') ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`);
        out.triggers = await rows(`SELECT TRIGGER_NAME AS name, ACTION_STATEMENT AS body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY TRIGGER_NAME`);
        out.fks = await rows(`SELECT CONSTRAINT_NAME AS name, DELETE_RULE AS del FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'DnChild'`);
    } else {
        out.columns = await rows(`SELECT column_name AS name, data_type AS type, character_maximum_length AS len, column_default AS dflt, is_nullable AS nullable FROM information_schema.columns WHERE table_schema = ANY(current_schemas(false)) AND table_name = 'DnParent' ORDER BY ordinal_position`);
        out.indexes = await rows(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename IN ('DnParent', 'DnChild') ORDER BY indexname`);
        out.triggers = await rows(`SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = to_regclass('"DnParent"') AND NOT tgisinternal ORDER BY tgname`);
        out.fks = await rows(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = to_regclass('"DnChild"') ORDER BY conname`);
    }
    return out;
}

const nullable = (eng, col) => (eng.name === 'sqlite' ? col.notnull === 0 : String(col.nullable).toUpperCase() === 'YES');

/** A schema instance as a script makes one: no migration runner, init({}). */
async function scriptSchema(Cls) {
    class Script extends schema {}
    const s = new Script(Cls);
    await s.init({});
    return s;
}

for (const eng of ENGINES) {
    const skip = (eng.name === 'sqlite' || eng.target) ? false : `set ${eng.envVar} to run`;
    const opts = eng.method ? { sqliteMethod: eng.method } : {};

    test(`${eng.label}: dropNotNull makes undeclared legacy columns optional and changes nothing else`, { skip }, async () => {
        const { ctx, Cls } = await fresh(eng);
        await build(eng, ctx);
        const { q, run, rows } = sqlFor(eng, ctx);
        const insertWithoutSecrets = () => run(`INSERT INTO ${q('DnParent')} (${q('name')}) VALUES ('three')`);
        if (eng.name === 'mysql') {
            // Strict mode: a NOT NULL column without a default refuses the row.
            await assert.rejects(insertWithoutSecrets(), /doesn't have a default value|cannot be null/i);
        } else {
            await assert.rejects(async () => insertWithoutSecrets(), /NOT NULL|null value/i);
        }

        const before = await snapshot(eng, ctx);
        const s = await scriptSchema(Cls);
        const res = await s.dropNotNull({ tableName: 'DnParent', name: ['client_secret_hash', 'client_secret_salt'], ...opts });
        assert.deepEqual(res.changed, ['client_secret_hash', 'client_secret_salt']);
        assert.deepEqual(res.skipped, []);
        if (eng.name === 'sqlite') assert.equal(res.method, eng.method);

        const afterSnap = await snapshot(eng, ctx);
        // Data, children, indexes, triggers and foreign keys are untouched.
        assert.deepEqual(afterSnap.parents, before.parents);
        assert.deepEqual(afterSnap.children, before.children);
        assert.deepEqual(afterSnap.log, before.log);
        for (const k of ['objects', 'indexes', 'triggers', 'fks']) {
            if (before[k]) assert.deepEqual(afterSnap[k], before[k], `${k} unchanged`);
        }
        // Columns: only the nullability of the two targets moved.
        assert.equal(afterSnap.columns.length, before.columns.length);
        for (let i = 0; i < before.columns.length; i++) {
            const b = before.columns[i];
            const a = afterSnap.columns[i];
            const target = b.name === 'client_secret_hash' || b.name === 'client_secret_salt';
            const strip = (c) => { const { notnull: _n, nullable: _y, ...rest } = c; return rest; };
            assert.deepEqual(strip(a), strip(b), `${b.name}: type/default/charset unchanged`);
            if (target) {
                assert.equal(nullable(eng, b), false);
                assert.equal(nullable(eng, a), true, `${b.name} is optional now`);
            } else {
                assert.equal(nullable(eng, a), nullable(eng, b), `${b.name} keeps its nullability`);
            }
        }

        // A row without the legacy secrets is accepted, the trigger still fires,
        // and the default of the salt still applies.
        await insertWithoutSecrets();
        const three = (await rows(`SELECT * FROM ${q('DnParent')} WHERE ${q('name')} = 'three'`))[0];
        assert.equal(three.client_secret_hash, null);
        assert.equal(three.client_secret_salt, 'salt, NOT NULL');
        assert.equal(three.legacy_note, 'note');
        assert.equal(Number((await rows(`SELECT COUNT(*) AS n FROM ${q('DnLog')}`))[0].n), 3);
        await run(`INSERT INTO ${q('DnParent')} (${q('name')}, ${q('client_secret_salt')}) VALUES ('four', NULL)`);
        // name stayed required.
        await assert.rejects(async () => run(`INSERT INTO ${q('DnParent')} (${q('name')}) VALUES (NULL)`), /NOT NULL|null value|cannot be null/i);
        if (eng.name === 'sqlite') {
            const db = ctx._SQLEngine.db;
            assert.deepEqual(db.pragma('foreign_key_check'), []);
            assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
            assert.equal(db.pragma('writable_schema', { simple: true }), 0);
        }
        // The cascade still works: deleting a parent takes its child.
        await run(`DELETE FROM ${q('DnParent')} WHERE ${q('id')} = 1`);
        assert.deepEqual((await rows(`SELECT ${q('parent_id')} FROM ${q('DnChild')} ORDER BY ${q('id')}`)).map(r => Number(r.parent_id)), [2]);

        // Re-running is a reported no-op; so are a missing column and table.
        const again = await s.dropNotNull({ tableName: 'DnParent', name: 'client_secret_hash', ...opts });
        assert.deepEqual(again.changed, []);
        assert.deepEqual(again.skipped, [{ name: 'client_secret_hash', reason: 'already nullable' }]);
        const missing = await s.dropNotNull({ tableName: 'DnParent', names: ['no_such_column', 'legacy_note'], ...opts });
        assert.deepEqual(missing.skipped, [{ name: 'no_such_column', reason: 'column does not exist' }, { name: 'legacy_note', reason: 'already nullable' }]);
        const noTable = await s.dropNotNull({ tableName: 'DnNoSuchTable', name: 'x', ...opts });
        assert.deepEqual(noTable.skipped, [{ name: 'x', reason: 'table does not exist' }]);

        // A key column is refused; bad input throws.
        await assert.rejects(s.dropNotNull({ tableName: 'DnParent', name: 'id', ...opts }), /primary key/);
        await assert.rejects(s.dropNotNull({ tableName: 'DnParent' }), /requires \{ tableName, name \}/);
        await assert.rejects(s.dropNotNull({ tableName: 'DnParent', name: 'x; DROP TABLE y' }), /invalid column name/);
    });
}

test('sqlite: the writable_schema edit works inside an open migration transaction', async () => {
    const { ctx, Cls } = await fresh({ name: 'sqlite' });
    await build({ name: 'sqlite' }, ctx);
    const db = ctx._SQLEngine.db;
    const s = await scriptSchema(Cls);
    db.exec('BEGIN');
    const res = await s.dropNotNull({ tableName: 'DnParent', name: 'client_secret_hash', sqliteMethod: 'schema-edit' });
    db.exec('COMMIT');
    assert.deepEqual(res.changed, ['client_secret_hash']);
    assert.equal(db.pragma('table_xinfo("DnParent")').find(c => c.name === 'client_secret_hash').notnull, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM "DnChild"').get().n, 2);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
});

test('sqlite: a failed integrity check rolls the schema edit back', async () => {
    const { ctx, Cls } = await fresh({ name: 'sqlite' });
    const db = ctx._SQLEngine.db;
    db.exec('DROP TABLE IF EXISTS "DnBad"; CREATE TABLE "DnBad" (id INTEGER PRIMARY KEY, a TEXT NOT NULL, v INTEGER CHECK (v > 0))');
    db.exec('PRAGMA ignore_check_constraints = ON; INSERT INTO "DnBad" VALUES (1, \'x\', -1); PRAGMA ignore_check_constraints = OFF;');
    const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'DnBad'").get().sql;
    const version = db.pragma('schema_version', { simple: true });
    const s = await scriptSchema(Cls);
    await assert.rejects(s.dropNotNull({ tableName: 'DnBad', name: 'a', sqliteMethod: 'schema-edit' }), /integrity_check/);
    assert.equal(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'DnBad'").get().sql, sql);
    assert.equal(db.pragma('schema_version', { simple: true }), version);
    assert.equal(db.pragma('writable_schema', { simple: true }), 0);
    assert.equal(db.pragma('table_xinfo("DnBad")').find(c => c.name === 'a').notnull, 1);
    assert.throws(() => db.prepare('INSERT INTO "DnBad" (id, a, v) VALUES (2, NULL, 1)').run(), /NOT NULL/);
});

test('sqlite text editor: removes only the NOT NULL clause, whatever surrounds it', () => {
    const cases = [
        ['CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL)', ['a'],
            'CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT, b TEXT NOT NULL)'],
        // Quoted names, a default that spells NOT NULL, a CHECK using IS NOT NULL, a comment.
        [`CREATE TABLE "t"("id" INTEGER PRIMARY KEY, "a" TEXT DEFAULT 'x, NOT NULL)' NOT NULL CHECK (a IS NOT NULL), -- a NOT NULL, here\n [b] TEXT)`, ['a'],
            `CREATE TABLE "t"("id" INTEGER PRIMARY KEY, "a" TEXT DEFAULT 'x, NOT NULL)' CHECK (a IS NOT NULL), -- a NOT NULL, here\n [b] TEXT)`],
        // A named constraint with a conflict clause; an FK action spelling SET NULL.
        ['CREATE TABLE t(id INTEGER PRIMARY KEY, p INTEGER REFERENCES q(id) ON DELETE SET NULL CONSTRAINT nn NOT NULL ON CONFLICT FAIL COLLATE NOCASE)', ['p'],
            'CREATE TABLE t(id INTEGER PRIMARY KEY, p INTEGER REFERENCES q(id) ON DELETE SET NULL COLLATE NOCASE)'],
        // Backtick names, case-insensitive match, table constraints after the columns.
        ['CREATE TABLE t(`Secret` varchar(20) not null default \'\', UNIQUE (`Secret`), CHECK (length(Secret) < 30))', ['secret'],
            'CREATE TABLE t(`Secret` varchar(20) default \'\', UNIQUE (`Secret`), CHECK (length(Secret) < 30))'],
    ];
    for (const [sql, names, expected] of cases) assert.equal(sqliteCreateWithoutNotNull(sql, names), expected);
    assert.throws(() => sqliteCreateWithoutNotNull('CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT)', ['a']), /could not find the NOT NULL clause/);
    assert.throws(() => sqliteCreateWithoutNotNull('CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT NOT NULL)', ['b']), /could not find the definition/);
});

test('mysql definition editor: NOT NULL becomes NULL, nothing else changes', () => {
    assert.equal(mysqlDefinitionWithNull(`varchar(20) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'x' COMMENT 'it''s NOT NULL'`),
        `varchar(20) CHARACTER SET latin1 COLLATE latin1_bin NULL DEFAULT 'x' COMMENT 'it''s NOT NULL'`);
    assert.equal(mysqlDefinitionWithNull(`int GENERATED ALWAYS AS ((\`a\` + 1)) STORED NOT NULL COMMENT 'a\\'s'`),
        `int GENERATED ALWAYS AS ((\`a\` + 1)) STORED NULL COMMENT 'a\\'s'`);
    assert.equal(mysqlDefinitionWithNull('varchar(20) DEFAULT NULL'), null);
});

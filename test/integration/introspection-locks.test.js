/**
 * 1.43.0: the gaps OpenBook hit converting to masterrecord only, closed
 * declaratively and proven on every engine:
 *   - schema.rebuildFullTextIndex (rows written before the index was made are found)
 *   - database.listRelations / listViews / relationKind, listRoutines, listTypes;
 *     tableExists answers base tables only
 *   - listIndexes lists an inline UNIQUE on SQLite, and reports keys (order,
 *     collation), partial + predicate, valid/ready and origin; getColumns
 *     reports primaryKey, default, rawDefault, maxLength
 *   - createIndex / createCompositeIndex with a declarative `where`
 *   - createGuard on: ['delete'] (a condition over the old row)
 *   - db.string(n) is VARCHAR(n)
 *   - insert() of an entity without a primary key on PostgreSQL
 *   - database.lockTable inside a transaction
 *   - ctx.connectionInTransaction for a context sharing another's transaction
 *   - ctx.injectFault / clearFaults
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
import { classifyStatement } from '../../faults.js';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());
process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';

class IlDoc {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string().nullable(); }
    body(db) { db.text().nullable(); }
}
class IlCredit {
    id(db) { db.integer().primary().auto(); }
    organization_id(db) { db.integer(); }
    idempotency_key(db) { db.string().nullable(); }
    status(db) { db.string().nullable(); }
}
class IlRun {
    id(db) { db.integer().primary().auto(); }
    launch_request_key(db) { db.string().nullable().unique(); }
    state(db) { db.string().notNullable().default('draft'); }
    tries(db) { db.integer().notNullable().default(0); }
}
class IlWide {
    legacy_key(db) { db.string(512).primary(); }
    file_id(db) { db.string(32).notNullable(); }
    how(db) { db.string(16).nullable(); }
    note(db) { db.string().nullable(); }
}
class IlLog {   // no primary key
    actor(db) { db.string().nullable(); }
    action(db) { db.string().nullable(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-introspection-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'il.sqlite') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

const TABLES = ['IlDoc', 'IlCredit', 'IlRun', 'IlWide', 'IlLog'];

function contextClass(eng) {
    return class IlCtx extends context {
        constructor() { super(); this.env(eng.target); for (const E of [IlDoc, IlCredit, IlRun, IlWide, IlLog]) this.dbset(E); }
    };
}

async function fresh(eng) {
    const Cls = contextClass(eng);
    const ctx = new Cls();
    await ctx._ensureReady();
    const m = new (class extends schema {})(Cls);
    await m.init({});
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const drop = async () => {
        await m.dropFullTextIndex({ tableName: 'IlDoc' }).catch(() => {});
        await m.dropGuard({ tableName: 'IlCredit', name: 'il_keep_settled' }).catch(() => {});
        await ctx.query(`DROP VIEW IF EXISTS ${q('IlDocView')}`);
        if (eng.name === 'postgres') {
            await ctx.query('DROP MATERIALIZED VIEW IF EXISTS "IlDocMat"');
            await ctx.query('DROP FUNCTION IF EXISTS "il_fn"()');
            await ctx.query('DROP TYPE IF EXISTS "il_mood"');
        }
        if (eng.name === 'mysql') await ctx._SQLEngine._executeUnprepared('DROP FUNCTION IF EXISTS `il_fn`');
        for (const t of TABLES) await ctx.query(`DROP TABLE IF EXISTS ${q(t)}`);
    };
    await drop();
    const entity = (name) => ctx.__entities.find(e => e.__name === name);
    for (const t of TABLES) await m.createTable(entity(t));
    return { ctx, Cls, m, q, drop };
}

const ftsWords = async (ctx, word) => (await ctx.IlDoc.search({ in: ['title', 'body'], query: word }).toList()).map(r => r.title).sort();

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`${eng.name}: rebuildFullTextIndex indexes the rows the table already held`, { skip }, async () => {
        const { ctx, m, drop } = await fresh(eng);
        try {
            await ctx.IlDoc.insert({ title: 'before', body: 'zebra crossing' });
            await m.createFullTextIndex({ tableName: 'IlDoc', columns: ['title', 'body'] });
            await ctx.IlDoc.insert({ title: 'after', body: 'zebra stripes' });
            if (eng.name === 'sqlite') {
                assert.deepEqual(await ftsWords(ctx, 'zebra'), ['after'], 'the repro: FTS5 external content indexes new rows only');
            }
            if (eng.name === 'postgres') {
                // PostgreSQL backfills at creation; make the index miss a row the way a disabled trigger would.
                await ctx.query('ALTER TABLE "IlDoc" DISABLE TRIGGER "ildoc_tsv_trigger"');
                await ctx.query('UPDATE "IlDoc" SET "__tsv" = NULL WHERE "title" = \'before\'');
                await ctx.query('ALTER TABLE "IlDoc" ENABLE TRIGGER "ildoc_tsv_trigger"');
                assert.deepEqual(await ftsWords(ctx, 'zebra'), ['after']);
            }
            await m.rebuildFullTextIndex({ tableName: 'IlDoc', columns: ['title', 'body'] });
            await m.rebuildFullTextIndex({ tableName: 'IlDoc', columns: ['title', 'body'] });   // idempotent
            assert.deepEqual(await ftsWords(ctx, 'zebra'), ['after', 'before']);
            await ctx.IlDoc.insert({ title: 'later', body: 'zebra herd' });
            assert.deepEqual(await ftsWords(ctx, 'zebra'), ['after', 'before', 'later'], 'the triggers still index new rows');
            if (eng.name === 'postgres') await assert.rejects(m.rebuildFullTextIndex({ tableName: 'IlDoc' }), /requires \{ tableName, columns/);
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: listRelations / listViews / relationKind tell tables from views; tableExists is base tables only`, { skip }, async () => {
        const { ctx, q, drop } = await fresh(eng);
        try {
            await ctx.query(`CREATE VIEW ${q('IlDocView')} AS SELECT ${q('id')}, ${q('title')} FROM ${q('IlDoc')}`);
            if (eng.name === 'postgres') await ctx.query('CREATE MATERIALIZED VIEW "IlDocMat" AS SELECT "id" FROM "IlDoc"');
            const relations = await ctx.database.listRelations();
            // MySQL with lower_case_table_names 2 (macOS) reports a view's name in lower case.
            const norm = (n) => (eng.name === 'mysql' && n.toLowerCase() === 'ildocview' ? 'IlDocView' : n);
            const kinds = Object.fromEntries(relations.filter(r => /^il/i.test(r.name)).map(r => [norm(r.name), r.kind]));
            assert.equal(kinds.IlDoc, 'table');
            assert.equal(kinds.IlDocView, 'view');
            const views = (await ctx.database.listViews()).filter(n => /^il/i.test(n)).map(norm);
            assert.deepEqual(views, eng.name === 'postgres' ? ['IlDocMat', 'IlDocView'] : ['IlDocView']);
            if (eng.name === 'postgres') assert.equal(kinds.IlDocMat, 'materialized view');
            assert.equal(await ctx.database.relationKind('IlDocView'), 'view');
            assert.equal(await ctx.database.relationKind('IlNothing'), null);
            assert.equal(await ctx.database.tableExists('IlDoc'), true);
            assert.equal(await ctx.database.tableExists('IlDocView'), false, 'a view is not a table');
            assert.ok(!(await ctx.database.listTables()).includes('IlDocView'));
            assert.deepEqual(relations.map(r => r.name), [...relations.map(r => r.name)].sort(), 'sorted by name');
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: listRoutines and listTypes`, { skip }, async () => {
        const { ctx, drop } = await fresh(eng);
        try {
            if (eng.name === 'sqlite') {
                assert.deepEqual(await ctx.database.listRoutines(), []);
                assert.deepEqual(await ctx.database.listTypes(), []);
                return;
            }
            const before = (await ctx.database.listRoutines()).map(r => r.name);
            if (eng.name === 'postgres') {
                await ctx.query('CREATE FUNCTION "il_fn"() RETURNS integer LANGUAGE sql AS \'SELECT 1\'');
                await ctx.query('CREATE TYPE "il_mood" AS ENUM (\'ok\', \'sad\')');
                assert.ok((await ctx.database.listTypes()).some(t => t.name === 'il_mood' && t.kind === 'enum'));
            } else {
                await ctx._SQLEngine._executeUnprepared('CREATE FUNCTION `il_fn`() RETURNS INT DETERMINISTIC RETURN 1');
                assert.deepEqual(await ctx.database.listTypes(), []);
            }
            const after = await ctx.database.listRoutines();
            assert.ok(!before.includes('il_fn'));
            assert.deepEqual(after.find(r => r.name === 'il_fn'), { name: 'il_fn', kind: 'function' });
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: listIndexes lists an inline UNIQUE, keys, partial predicate, valid/ready, origin`, { skip }, async () => {
        const { ctx, m, drop } = await fresh(eng);
        try {
            const runIdx = await ctx.database.listIndexes('IlRun');
            const inline = runIdx.find(i => i.unique && i.columns.join() === 'launch_request_key');
            assert.ok(inline, `the inline .unique() index is listed: ${JSON.stringify(runIdx)}`);
            assert.equal(inline.partial, false);
            assert.equal(inline.predicate, null);
            assert.equal(inline.valid, true);
            assert.equal(inline.ready, true);
            assert.deepEqual(inline.keys, [{ column: 'launch_request_key', order: 'asc', collation: null, prefixLength: eng.name === 'mysql' ? null : null }]);
            assert.equal(inline.origin, eng.name === 'mysql' ? 'index' : 'constraint');
            if (eng.name === 'sqlite') assert.match(inline.name, /^sqlite_autoindex_IlRun_/);

            await m.createCompositeIndex({ tableName: 'IlCredit', indexName: 'ix_ilcredit_org_status', columns: ['organization_id', 'status'] });
            const plain = (await ctx.database.listIndexes('IlCredit')).find(i => i.name === 'ix_ilcredit_org_status');
            assert.deepEqual({ ...plain, keys: plain.keys.map(k => [k.column, k.order]) }, {
                name: 'ix_ilcredit_org_status', table: 'IlCredit', unique: false, columns: ['organization_id', 'status'],
                keys: [['organization_id', 'asc'], ['status', 'asc']], partial: false, predicate: null, valid: true, ready: true, origin: 'index',
            });
            if (eng.name !== 'mysql') {
                await m.createCompositeIndex({ tableName: 'IlCredit', indexName: 'ix_ilcredit_desc',
                    columns: [{ column: 'organization_id', order: 'desc' }, { column: 'status', collation: eng.name === 'sqlite' ? 'NOCASE' : 'C' }] });
                const desc = (await ctx.database.listIndexes('IlCredit')).find(i => i.name === 'ix_ilcredit_desc');
                assert.deepEqual(desc.keys, [
                    { column: 'organization_id', order: 'desc', collation: null, prefixLength: null },
                    { column: 'status', order: 'asc', collation: eng.name === 'sqlite' ? 'NOCASE' : 'C', prefixLength: null },
                ]);
            } else {
                await ctx.query('CREATE INDEX `ix_ilcredit_prefix` ON `IlCredit` (`status`(10), `organization_id` DESC)');
                await m.createCompositeIndex({ tableName: 'IlCredit', indexName: 'ix_ilcredit_desc', columns: ['status', { column: 'organization_id', order: 'desc' }] });
                assert.deepEqual((await ctx.database.listIndexes('IlCredit')).find(i => i.name === 'ix_ilcredit_desc').keys.map(k => k.order), ['asc', 'desc']);
                await assert.rejects(m.createCompositeIndex({ tableName: 'IlCredit', indexName: 'ix_x', columns: [{ column: 'status', collation: 'utf8mb4_bin' }] }), /cannot name one/);
                const prefix = (await ctx.database.listIndexes('IlCredit')).find(i => i.name === 'ix_ilcredit_prefix');
                assert.deepEqual(prefix.keys, [
                    { column: 'status', order: 'asc', collation: null, prefixLength: 10 },
                    { column: 'organization_id', order: 'desc', collation: null, prefixLength: null },
                ]);
            }
            await assert.rejects(m.createCompositeIndex({ tableName: 'IlCredit', indexName: 'ix_y', columns: [{ column: 'status', order: 'sideways' }] }), /'asc' or 'desc'/);
            await assert.rejects(m.createCompositeIndex({ tableName: 'IlCredit', indexName: 'ix_y', columns: [{ column: 'status', collation: 'C" ; DROP' }] }), /identifier/);
            // Every listed row has the full shape, all indexes of the schema included.
            for (const i of await ctx.database.listIndexes()) {
                assert.deepEqual(Object.keys(i), ['name', 'table', 'unique', 'columns', 'keys', 'partial', 'predicate', 'valid', 'ready', 'origin']);
            }
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: createIndex / createCompositeIndex take a declarative where (a partial index)`, { skip }, async () => {
        const { ctx, m, drop } = await fresh(eng);
        try {
            const spec = { tableName: 'IlCredit', columnName: 'idempotency_key', indexName: 'idx_il_credit_idem', unique: true, where: { column: 'idempotency_key', isNull: false } };
            if (eng.name === 'mysql') {
                await assert.rejects(m.createIndex(spec), /MySQL does not support partial/);
                return;
            }
            await m.createIndex(spec);
            await m.createCompositeIndex({ tableName: 'IlCredit', indexName: 'ix_il_credit_open', columns: ['organization_id'],
                where: { all: [{ column: 'status', notEquals: 'settled' }, { any: [{ column: 'idempotency_key', isNull: true }, { not: { column: 'organization_id', equals: 0 } }] }] } });
            const idx = await ctx.database.listIndexes('IlCredit');
            const idem = idx.find(i => i.name === 'idx_il_credit_idem');
            assert.equal(idem.unique, true);
            assert.equal(idem.partial, true);
            assert.match(idem.predicate, /idempotency_key"? IS NOT NULL/);
            const open = idx.find(i => i.name === 'ix_il_credit_open');
            assert.equal(open.partial, true);
            assert.match(open.predicate, /settled/);
            // The partial unique index behaves as one: NULL keys repeat, a key does not.
            await ctx.IlCredit.insert({ organization_id: 1, idempotency_key: null });
            await ctx.IlCredit.insert({ organization_id: 1, idempotency_key: null });
            await ctx.IlCredit.insert({ organization_id: 1, idempotency_key: 'k1' });
            await assert.rejects(ctx.IlCredit.insert({ organization_id: 2, idempotency_key: 'k1' }));
            // Refused: SQL text inside a condition is impossible; exists does not fit an index; values are literals.
            await assert.rejects(m.createIndex({ ...spec, indexName: 'x1', where: { exists: { tableName: 'IlRun', match: { id: 'organization_id' } } } }), /cannot use exists/);
            await assert.rejects(m.createIndex({ ...spec, indexName: 'x2', where: { column: 'a; DROP TABLE x', isNull: true } }), /identifier/);
            await assert.rejects(m.createIndex({ ...spec, indexName: 'x3', where: true }), /condition, not true/);
            await assert.rejects(m.createIndex({ ...spec, indexName: 'x4', where: { column: 'status', equals: { sql: '1' } } }), /strings, finite numbers or booleans/);
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: getColumns reports primaryKey, default, rawDefault, maxLength; db.string(n) is VARCHAR(n)`, { skip }, async () => {
        const { ctx, drop } = await fresh(eng);
        try {
            const run = Object.fromEntries((await ctx.database.getColumns('IlRun')).map(c => [c.name, c]));
            assert.equal(run.id.primaryKey, true);
            assert.equal(run.state.primaryKey, false);
            assert.equal(run.state.default, 'draft');
            assert.ok(run.state.rawDefault && run.state.rawDefault.includes('draft'), run.state.rawDefault);
            assert.equal(run.tries.default, '0');
            assert.equal(run.launch_request_key.default, null);
            assert.equal(run.launch_request_key.rawDefault, null);
            assert.deepEqual(Object.keys(run.id), ['name', 'type', 'nullable', 'primaryKey', 'default', 'rawDefault', 'maxLength']);

            const wide = Object.fromEntries((await ctx.database.getColumns('IlWide')).map(c => [c.name, c]));
            assert.equal(wide.legacy_key.primaryKey, true);
            if (eng.name === 'sqlite') {
                // SQLite stores every string as TEXT and enforces no length.
                for (const c of Object.values(wide)) { assert.equal(c.type, 'text'); assert.equal(c.maxLength, null); }
            } else {
                assert.deepEqual(['legacy_key', 'file_id', 'how', 'note'].map(n => wide[n].maxLength), [512, 32, 16, 255]);
                await ctx.IlWide.insert({ legacy_key: 'k'.repeat(400), file_id: 'f'.repeat(32) });
                await assert.rejects(ctx.IlWide.insert({ legacy_key: 'x', file_id: 'f'.repeat(33) }), /too long|Data too long/);
            }
            assert.throws(() => { class Bad { name(db) { db.string(0); } } const C = class extends context { constructor() { super(); this.env(eng.target); this.dbset(Bad); } }; new C(); }, /db.string\(length\) takes a whole number/);
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: createGuard on: ['delete'] refuses deletes by a condition over the old row`, { skip }, async () => {
        const { ctx, m, drop } = await fresh(eng);
        try {
            await ctx.IlCredit.insert({ organization_id: 1, status: 'settled' });
            await ctx.IlCredit.insert({ organization_id: 1, status: 'open' });
            await ctx.IlCredit.insert({ organization_id: 2, status: 'open' });
            await ctx.IlRun.insert({ launch_request_key: 'r2', state: 'x' });
            await m.createGuard({ tableName: 'IlCredit', name: 'il_keep_settled', on: ['delete', 'update'],
                refuseWhen: { any: [{ column: 'status', equals: 'settled' }, { exists: { tableName: 'IlRun', match: { launch_request_key: 'status' } } }] },
                message: 'Settled credits stay' });
            await assert.rejects(ctx.IlCredit.where('c => c.status == $$', 'settled').executeDelete(), /Settled credits stay/);
            const tracked = await ctx.IlCredit.where('c => c.status == $$', 'settled').single();
            ctx.IlCredit.remove(tracked);
            await assert.rejects(ctx.saveChanges(), /Settled credits stay/);
            ctx.clearChangeTracker();
            assert.equal(await ctx.IlCredit.where('c => c.organization_id == $$', 2).executeDelete(), 1, 'an open credit deletes');
            // update reads the NEW row in the same guard; insert is not guarded
            await assert.rejects(ctx.IlCredit.where('c => c.status == $$', 'open').executeUpdate({ status: 'settled' }), /Settled credits stay/);
            await ctx.IlCredit.insert({ organization_id: 3, status: 'settled' });
            assert.equal(await ctx.IlCredit.count(), 3);
            await m.dropGuard({ tableName: 'IlCredit', name: 'il_keep_settled' });
            assert.equal(await ctx.IlCredit.executeDelete(), 3);
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: insert() of an entity without a primary key answers the row`, { skip }, async () => {
        const { ctx, drop } = await fresh(eng);
        try {
            const row = await ctx.IlLog.insert({ actor: 'a', action: 'login' });
            assert.equal(row.actor, 'a');
            assert.equal(row.action, 'login');
            const rows = await ctx.IlLog.insert([{ actor: 'b', action: 'x' }, { actor: 'c', action: 'y' }]);
            assert.equal(rows.length, 2);
            ctx.IlLog.add({ actor: 'd', action: 'z' });
            await ctx.saveChanges();
            assert.deepEqual((await ctx.IlLog.orderBy('l => l.actor').toObjectList()).map(r => r.actor), ['a', 'b', 'c', 'd']);
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: lockTable inside a transaction; connectionInTransaction sees a shared transaction`, { skip }, async () => {
        const { ctx, Cls, drop } = await fresh(eng);
        try {
            await assert.rejects(ctx.database.lockTable('IlDoc', { mode: 'share row exclusive' }),
                eng.name === 'mysql' ? /not supported on MySQL/ : /call it inside ctx.transaction/);
            await assert.rejects(ctx.database.lockTable('IlDoc', { mode: 'share; DROP' }), /unknown lockTable mode/);
            await assert.rejects(ctx.database.lockTable('Il"Doc'), /identifiers/);
            await assert.rejects(ctx.database.lockTable('IlDoc', { nowait: true }), /no option 'nowait'/);
            if (eng.name === 'mysql') {
                await ctx.transaction(async () => { await assert.rejects(ctx.database.lockTable(['IlDoc']), /advisoryLock/); });
                return;
            }
            const seen = [];
            const off = ctx.on('command', ({ sql }) => seen.push(sql));
            assert.equal(ctx.connectionInTransaction, false);
            await ctx.transaction(async () => {
                assert.equal(ctx.connectionInTransaction, true);
                await ctx.database.lockTable(['IlDoc', 'IlCredit'], { mode: 'share row exclusive' });
                await assert.rejects(ctx.database.lockTable('IlMissing'), /does not exist/);
                if (eng.name === 'postgres') {
                    // A second context on the same connection settings shares the engine and the transaction.
                    const other = new Cls();
                    await other._ensureReady();
                    assert.equal(other.inTransaction, false);
                    assert.equal(other.connectionInTransaction, true);
                    // Another connection cannot write to a table locked SHARE ROW EXCLUSIVE until the commit.
                    const pg = (await import('pg')).default;
                    const client = new pg.Client({ ...eng.target, type: undefined });
                    await client.connect();
                    try {
                        await client.query("SET lock_timeout = '300ms'");
                        await assert.rejects(client.query('INSERT INTO "IlDoc" ("title") VALUES (\'blocked\')'), /lock timeout/);
                    } finally { await client.end(); }
                }
            });
            off();
            assert.equal(ctx.connectionInTransaction, false);
            if (eng.name === 'postgres') assert.ok(seen.some(s => s === 'LOCK TABLE "IlDoc", "IlCredit" IN SHARE ROW EXCLUSIVE MODE'), seen.join('\n'));
            if (eng.name === 'sqlite') {
                // The write lock is taken at lockTable: another connection to the file cannot write until the commit.
                const Database = (await import('better-sqlite3')).default;
                const other = new Database(eng.target.connection, { timeout: 50 });
                try {
                    await ctx.transaction(async () => {
                        assert.doesNotThrow(() => other.prepare('INSERT INTO "IlDoc" ("title") VALUES (\'free\')').run(), 'a deferred transaction holds no write lock yet');
                        await ctx.database.lockTable('IlDoc', { mode: 'exclusive' });
                        assert.throws(() => other.prepare('INSERT INTO "IlDoc" ("title") VALUES (\'blocked\')').run(), /locked|busy/i);
                    });
                    other.prepare('INSERT INTO "IlDoc" ("title") VALUES (\'after\')').run();
                } finally { other.close(); }
            }
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: injectFault fails the matching statement before or after it runs`, { skip }, async () => {
        const { ctx, m, drop } = await fresh(eng);
        try {
            // after: the ALTER lands, the caller is told it failed (a lost acknowledgement)
            const lost = ctx.injectFault({ op: 'addColumn', table: 'IlDoc', column: 'extra', when: 'after', error: { message: 'lost', code: 'ETIMEDOUT' } });
            await assert.rejects(m.addColumn({ tableName: 'IlDoc', name: 'extra', type: 'integer', nullable: true }), (e) => e.code === 'ETIMEDOUT' && e.message === 'lost');
            assert.equal(lost.hits, 1);
            assert.ok((await ctx.database.getColumns('IlDoc')).some(c => c.name === 'extra'), 'the column landed');
            // before: the statement never runs
            ctx.injectFault({ op: 'addColumn', table: 'IlDoc', error: 'busy' });
            await assert.rejects(m.addColumn({ tableName: 'IlDoc', name: 'extra2', type: 'integer', nullable: true }), /busy/);
            assert.ok(!(await ctx.database.getColumns('IlDoc')).some(c => c.name === 'extra2'));
            // once (times: 1 by default): the retry goes through
            await m.addColumn({ tableName: 'IlDoc', name: 'extra2', type: 'integer', nullable: true });
            // every write refused, reads allowed, until removed
            const noWrites = ctx.injectFault({ op: 'write', times: Infinity, error: 'must not write' });
            await assert.rejects(ctx.IlDoc.insert({ title: 'x' }), /must not write/);
            await assert.rejects(ctx.IlDoc.executeUpdate({ title: 'y' }), /must not write/);
            await assert.rejects(m.dropColumn({ tableName: 'IlDoc', name: 'extra' }), /must not write/);
            assert.equal(await ctx.IlDoc.count(), 0);
            assert.equal(noWrites.hits, 3);
            noWrites.remove();
            await ctx.IlDoc.insert({ title: 'x' });
            // table-scoped: other tables are untouched; clearFaults removes it
            ctx.injectFault({ op: 'insert', table: 'IlCredit', times: Infinity });
            await ctx.IlDoc.insert({ title: 'y' });
            await assert.rejects(ctx.IlCredit.insert({ organization_id: 1 }), /injected fault/);
            ctx.clearFaults();
            await ctx.IlCredit.insert({ organization_id: 1 });
            // injected before the context connected: attaches when it does
            const late = new (contextClass(eng))();
            const pending = late.injectFault({ op: 'select', table: 'IlDoc', error: 'read refused' });
            await assert.rejects(late.IlDoc.count(), /read refused/);
            assert.equal(pending.hits, 1);
            assert.equal(await late.IlDoc.count(), 2);
            await late.close();
            assert.throws(() => ctx.injectFault({ op: 'truncate' }), /op must be one of/);
            assert.throws(() => ctx.injectFault({ op: 'insert', column: 'x' }), /column goes with/);
            assert.throws(() => ctx.injectFault({ op: 'insert', times: 0 }), /times/);
            assert.throws(() => ctx.injectFault({ op: 'insert', sql: 'x' }), /no option 'sql'/);
        } finally { ctx.clearFaults(); await drop(); await ctx.close(); }
    });
}

test('classifyStatement names the statement kind, table and column on every dialect', () => {
    const c = (sql) => { const r = classifyStatement(sql); return [[...r.kinds].filter(k => !['any', 'write', 'ddl'].includes(k)).join(','), r.table, r.column]; };
    assert.deepEqual(c('ALTER TABLE "BuildRun" ADD COLUMN "credits_charged" INTEGER'), ['alterTable,addColumn', 'BuildRun', 'credits_charged']);
    assert.deepEqual(c('ALTER TABLE `T` ADD `c` INT NULL'), ['alterTable,addColumn', 'T', 'c']);
    assert.deepEqual(c('ALTER TABLE [T] ADD COLUMN IF NOT EXISTS c TEXT'), ['alterTable,addColumn', 'T', 'c']);
    assert.deepEqual(c('ALTER TABLE "T" ADD CONSTRAINT "fk" FOREIGN KEY ("a") REFERENCES "U" ("id")'), ['alterTable', 'T', null]);
    assert.deepEqual(c('ALTER TABLE "T" DROP COLUMN IF EXISTS "c"'), ['alterTable,dropColumn', 'T', 'c']);
    assert.deepEqual(c('INSERT INTO "public"."T" ("a") VALUES ($1)'), ['insert', 'T', null]);
    assert.deepEqual(c('INSERT OR IGNORE INTO T (a) VALUES (1)'), ['insert', 'T', null]);
    assert.deepEqual(c('UPDATE `T` SET a = 1'), ['update', 'T', null]);
    assert.deepEqual(c('DELETE FROM [T] WHERE 0'), ['delete', 'T', null]);
    assert.deepEqual(c('  SELECT COUNT(*) FROM "T" AS t'), ['select', 'T', null]);
    assert.deepEqual(c('CREATE UNIQUE INDEX IF NOT EXISTS "ix" ON "T"("a") WHERE "a" IS NOT NULL'), ['createIndex', 'T', null]);
    assert.deepEqual(c('CREATE VIRTUAL TABLE IF NOT EXISTS [T_fts] USING fts5(a)'), ['createTable', 'T_fts', null]);
    assert.deepEqual(c('DROP INDEX `ix` ON `T`'), ['dropIndex', 'T', null]);
    assert.deepEqual(c('DROP INDEX IF EXISTS "ix"'), ['dropIndex', null, null]);
    assert.deepEqual(c('DROP TABLE IF EXISTS "T"'), ['dropTable', 'T', null]);
    assert.equal(classifyStatement('COMMIT').kinds.size, 0, 'transaction control is never matched');
});

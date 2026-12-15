/**
 * Row guards (1.42.0): schema.createGuard / dropGuard refuse writes
 * declaratively, compiled to each engine's trigger, with no SQL text from the
 * caller.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js).
 *
 * The cases are the ones that needed hand-written triggers before:
 *   - refuse insert/update of a Workspace whose organization has a
 *     DeletedOrganization row, unless the row's status is 'deleted'
 *     (Vibeforce's tombstone guard);
 *   - refuse every insert into a table (a test that makes writes fail).
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';
import schema from '../../Migrations/schema.js';
import { normalizeGuardSpec, createGuardStatements } from '../../Migrations/guards.js';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());
process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';

class RgWorkspace {
    id(db) { db.integer().primary().auto(); }
    organization_id(db) { db.integer(); }
    status(db) { db.string().nullable(); }
    note(db) { db.string().nullable(); }
}
class RgDeletedOrg {
    id(db) { db.integer().primary().auto(); }
    organization_id(db) { db.integer(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-guards-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'guards.sqlite') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

const TOMBSTONE = {
    tableName: 'RgWorkspace', name: 'rg_deleted_org_guard', on: ['insert', 'update'],
    refuseWhen: { all: [
        { exists: { tableName: 'RgDeletedOrg', match: { organization_id: 'organization_id' } } },
        { column: 'status', notEquals: 'deleted' },
    ] },
    message: 'Organization deleted',
};

async function fresh(eng) {
    const Cls = class extends context { constructor() { super(); this.env(eng.target); this.dbset(RgWorkspace); this.dbset(RgDeletedOrg); } };
    const ctx = new Cls();
    await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const m = new (class extends schema {})(Cls);
    for (const name of ['rg_deleted_org_guard', 'rg_no_inserts', 'rg_lit']) await m.dropGuard({ tableName: 'RgWorkspace', name });
    await ctx.query(`DROP TABLE IF EXISTS ${q('RgWorkspace')}`);
    await ctx.query(`DROP TABLE IF EXISTS ${q('RgDeletedOrg')}`);
    await ctx.query(`CREATE TABLE ${q('RgWorkspace')} (${q('id')} ${pk}, ${q('organization_id')} INTEGER, ${q('status')} VARCHAR(20), ${q('note')} VARCHAR(200))`);
    await ctx.query(`CREATE TABLE ${q('RgDeletedOrg')} (${q('id')} ${pk}, ${q('organization_id')} INTEGER)`);
    const drop = async () => {
        for (const name of ['rg_deleted_org_guard', 'rg_no_inserts', 'rg_lit']) await m.dropGuard({ tableName: 'RgWorkspace', name });
        await ctx.query(`DROP TABLE IF EXISTS ${q('RgWorkspace')}`);
        await ctx.query(`DROP TABLE IF EXISTS ${q('RgDeletedOrg')}`);
    };
    return { ctx, m, drop };
}

const refused = (message) => (err) => {
    assert.ok(err instanceof Error, 'an Error reaches the caller');
    assert.match(err.message, new RegExp(message));
    return true;
};

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`${eng.name}: a tombstone guard refuses inserts and updates for a deleted organization, through every write path`, { skip }, async () => {
        const { ctx, m, drop } = await fresh(eng);
        try {
            await m.createGuard(TOMBSTONE);
            await m.createGuard(TOMBSTONE);     // replaces itself: idempotent

            await ctx.RgWorkspace.insert({ organization_id: 1, status: 'active' });
            await ctx.RgWorkspace.insert({ organization_id: 2, status: 'active' });
            await ctx.RgDeletedOrg.insert({ organization_id: 1 });

            // insert(), add()+saveChanges(), executeUpdate() and a tracked update all refuse.
            await assert.rejects(ctx.RgWorkspace.insert({ organization_id: 1, status: 'active' }), refused('Organization deleted'));
            ctx.RgWorkspace.add({ organization_id: 1, status: 'paused' });
            await assert.rejects(ctx.saveChanges(), refused('Organization deleted'));
            ctx.clearChangeTracker();
            await assert.rejects(ctx.RgWorkspace.where('w => w.organization_id == $$', 1).executeUpdate({ note: 'x' }), refused('Organization deleted'));
            const row = await ctx.RgWorkspace.where('w => w.organization_id == $$', 1).single();
            row.note = 'tracked';
            await assert.rejects(ctx.saveChanges(), refused('Organization deleted'));
            ctx.clearChangeTracker();

            // Allowed: other organizations, the 'deleted' status, and a NULL status (SQL: NULL <> 'deleted' is not true).
            await ctx.RgWorkspace.insert({ organization_id: 2, status: 'active' });
            await ctx.RgWorkspace.insert({ organization_id: 1, status: 'deleted' });
            await ctx.RgWorkspace.insert({ organization_id: 1 });
            assert.equal(await ctx.RgWorkspace.where('w => w.organization_id == $$ && w.status == $$', 1, 'active').executeUpdate({ status: 'deleted' }), 1);
            assert.equal(await ctx.RgWorkspace.where('w => w.organization_id == $$', 1).count(), 3);
            assert.equal(await ctx.RgWorkspace.where('w => w.note == $$', 'tracked').count(), 0, 'the refused writes left nothing');

            // dropGuard removes it, twice is fine.
            await m.dropGuard({ tableName: 'RgWorkspace', name: 'rg_deleted_org_guard' });
            await m.dropGuard({ tableName: 'RgWorkspace', name: 'rg_deleted_org_guard' });
            await ctx.RgWorkspace.insert({ organization_id: 1, status: 'active' });
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: refuseWhen true refuses every insert; on: ['insert'] leaves updates alone; drop restores writes`, { skip }, async () => {
        const { ctx, m, drop } = await fresh(eng);
        try {
            await ctx.RgWorkspace.insert({ organization_id: 5, status: 'active' });
            await m.createGuard({ tableName: 'RgWorkspace', name: 'rg_no_inserts', on: ['insert'], refuseWhen: true, message: 'Inserts are switched off' });
            await assert.rejects(ctx.RgWorkspace.insert({ organization_id: 6 }), refused('Inserts are switched off'));
            assert.equal(await ctx.RgWorkspace.where('w => w.organization_id == $$', 5).executeUpdate({ status: 'paused' }), 1);
            // Replacing with on: ['update'] drops the insert trigger it had.
            await m.createGuard({ tableName: 'RgWorkspace', name: 'rg_no_inserts', on: ['update'], refuseWhen: true, message: 'Updates are switched off' });
            await ctx.RgWorkspace.insert({ organization_id: 6 });
            await assert.rejects(ctx.RgWorkspace.where('w => w.organization_id == $$', 5).executeUpdate({ status: 'x' }), refused('Updates are switched off'));
            await m.dropGuard({ tableName: 'RgWorkspace', name: 'rg_no_inserts' });
            await ctx.RgWorkspace.insert({ organization_id: 7 });
            assert.equal(await ctx.RgWorkspace.count(), 3);
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: values and messages are literals, never SQL; any / not / isNull / equals / notExists`, { skip }, async () => {
        const { ctx, m, drop } = await fresh(eng);
        try {
            const tricky = "it's \\ a 'quote' -- ; DROP TABLE x";
            await m.createGuard({
                tableName: 'RgWorkspace', name: 'rg_lit', on: ['insert'],
                refuseWhen: { any: [
                    { column: 'note', equals: tricky },
                    { all: [{ column: 'status', isNull: true }, { not: { column: 'organization_id', equals: 9 } }] },
                    { all: [{ column: 'status', equals: 'orphan' }, { notExists: { tableName: 'RgDeletedOrg', match: { organization_id: 'organization_id' } } }] },
                ] },
                message: "Refused: it's \\ guarded",
            });
            await assert.rejects(ctx.RgWorkspace.insert({ organization_id: 1, status: 'a', note: tricky }), (e) => { assert.equal(e.message.includes("Refused: it's \\ guarded"), true, e.message); return true; });
            await ctx.RgWorkspace.insert({ organization_id: 1, status: 'a', note: tricky + ' ' });     // not equal: allowed
            await assert.rejects(ctx.RgWorkspace.insert({ organization_id: 1 }), /Refused/);           // NULL status, org not 9
            await ctx.RgWorkspace.insert({ organization_id: 9 });                                      // NULL status, org 9
            await assert.rejects(ctx.RgWorkspace.insert({ organization_id: 3, status: 'orphan' }), /Refused/);
            await ctx.RgDeletedOrg.insert({ organization_id: 3 });
            await ctx.RgWorkspace.insert({ organization_id: 3, status: 'orphan' });                    // now exists: allowed
            assert.equal(await ctx.RgWorkspace.count(), 3);
            assert.equal(await ctx.query(eng.name === 'mysql' ? 'SELECT 1 AS one FROM `RgDeletedOrg` LIMIT 1' : 'SELECT 1 AS one FROM "RgDeletedOrg" LIMIT 1').then(r => r.length), 1, 'nothing was dropped');
        } finally { await drop(); await ctx.close(); }
    });

    test(`${eng.name}: createGuard checks its input and its table before touching the database`, { skip }, async () => {
        const { ctx, m, drop } = await fresh(eng);
        try {
            const base = { tableName: 'RgWorkspace', name: 'rg_lit', refuseWhen: true, message: 'm' };
            await assert.rejects(m.createGuard({ ...base, name: 'x; DROP TABLE y' }), /identifier/);
            await assert.rejects(m.createGuard({ ...base, tableName: 'Rg"Workspace' }), /identifier/);
            // 'delete' is accepted since 1.43.0 (see introspection-locks.test.js); anything else is refused.
            await assert.rejects(m.createGuard({ ...base, on: ['truncate'] }), /'insert', 'update' and 'delete'/);
            await assert.rejects(m.createGuard({ ...base, message: '' }), /message/);
            await assert.rejects(m.createGuard({ ...base, message: 'x'.repeat(129) }), /at most 128/);
            await assert.rejects(m.createGuard({ ...base, message: 'line\nbreak' }), /control characters/);
            await assert.rejects(m.createGuard({ ...base, refuseWhen: undefined }), /refuseWhen/);
            await assert.rejects(m.createGuard({ ...base, refuseWhen: 'status = 1' }), /true or an object/);
            await assert.rejects(m.createGuard({ ...base, refuseWhen: { column: 'status', equals: null } }), /isNull for NULL/);
            await assert.rejects(m.createGuard({ ...base, refuseWhen: { column: 'status', equals: 'a', notEquals: 'b' } }), /exactly one/);
            await assert.rejects(m.createGuard({ ...base, refuseWhen: { exists: { tableName: 'RgDeletedOrg', match: {} } } }), /at least one/);
            await assert.rejects(m.createGuard({ ...base, refuseWhen: { sql: '1=1' } }), /unknown guard condition/);
            await assert.rejects(m.createGuard({ ...base, extra: 1 }), /no option 'extra'/);
            await assert.rejects(m.createGuard({ ...base, tableName: 'RgMissing' }), /does not exist/);
            await m.dropGuard({ tableName: 'RgMissing', name: 'rg_lit' });     // nothing there: no-op
            await ctx.RgWorkspace.insert({ organization_id: 1 });              // no guard was made
        } finally { await drop(); await ctx.close(); }
    });
}

test('guard statements per engine (what createGuard runs)', () => {
    const spec = normalizeGuardSpec(TOMBSTONE, 'createGuard');
    const [fn, trig] = createGuardStatements(spec, 'postgres');
    assert.match(fn, /^CREATE OR REPLACE FUNCTION "rg_deleted_org_guard"\(\) RETURNS trigger LANGUAGE plpgsql/);
    assert.match(fn, /IF \(EXISTS \(SELECT 1 FROM "RgDeletedOrg" WHERE "RgDeletedOrg"\."organization_id" = NEW\."organization_id"\) AND NEW\."status" <> 'deleted'\) THEN RAISE EXCEPTION USING MESSAGE = 'Organization deleted';/);
    assert.equal(trig, 'CREATE TRIGGER "rg_deleted_org_guard" BEFORE INSERT OR UPDATE ON "RgWorkspace" FOR EACH ROW EXECUTE FUNCTION "rg_deleted_org_guard"()');
    const sqlite = createGuardStatements(spec, 'sqlite');
    assert.deepEqual(sqlite.map(s => s.split(' ON ')[0]), ['CREATE TRIGGER "rg_deleted_org_guard_insert" BEFORE INSERT', 'CREATE TRIGGER "rg_deleted_org_guard_update" BEFORE UPDATE']);
    assert.match(sqlite[0], /WHEN \(EXISTS .*\) BEGIN SELECT RAISE\(ABORT, 'Organization deleted'\); END$/);
    const mysql = createGuardStatements(spec, 'mysql');
    assert.match(mysql[0], /^CREATE TRIGGER `rg_deleted_org_guard_insert` BEFORE INSERT ON `RgWorkspace` FOR EACH ROW BEGIN IF .* THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Organization deleted'; END IF; END$/);
    // MySQL also escapes backslashes in literals; the others take them as is.
    const lit = normalizeGuardSpec({ tableName: 'T', name: 'g', refuseWhen: { column: 'c', equals: "a\\'b" }, message: 'm' }, 'createGuard');
    assert.match(createGuardStatements(lit, 'mysql')[0], /`c` = 'a\\\\''b'/);
    assert.match(createGuardStatements(lit, 'postgres')[0], /"c" = 'a\\''b'/);
});

test('a value or message holding the PostgreSQL quote tag is refused before any SQL is made', () => {
    const base = { tableName: 'Workspace', name: 'tag_guard', on: ['insert'], message: 'No' };
    assert.throws(() => normalizeGuardSpec({ ...base, refuseWhen: { column: 'status', equals: "x$mr_guard$; DROP TABLE t; --" } }), /must not contain \$mr_guard\$/);
    assert.throws(() => normalizeGuardSpec({ ...base, refuseWhen: true, message: 'a$mr_guard$b' }), /must not contain \$mr_guard\$/);
    assert.doesNotThrow(() => normalizeGuardSpec({ ...base, refuseWhen: { column: 'status', equals: 'cost $5' } }));
});

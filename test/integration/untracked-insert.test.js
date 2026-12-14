/**
 * insert(): one row written now, without the change tracker, on every engine.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js). The point of insert() is that
 * it does not touch the tracker: a pending add() on the same context stays
 * pending and unsaved, and a failing insert leaves the tracker as it was.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());

class UiTeam {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}

class UiEvent {
    id(db) { db.integer().primary().auto(); }
    action(db) { db.string().notNullable(); }
    ref(db) { db.string().nullable(); }
    kind(db) { db.string().nullable(); }        // NOT NULL in the table only: the driver refuses it
    level(db) { db.integer().default(3); }
    ok(db) { db.boolean().nullable(); }
    label(db) { db.string().nullable(); db.set(v => (typeof v === 'string' ? v.trim() : v)); }
    stamp(db) { db.string().nullable(); }
    UiTeam(db) { db.belongsTo('UiTeam', 'team_id').nullable(); }
    beforeSave() { if (!this.stamp) this.stamp = 'hooked'; }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-insert-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function fresh(eng) {
    const master = `uinsert_${eng.name}`;
    const ctxName = `UInsertCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(UiTeam); this.dbset(UiEvent); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const bool = eng.name === 'postgres' ? 'BOOLEAN' : 'INTEGER';
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    await run(`DROP TABLE IF EXISTS ${q('UiEvent')}`);
    await run(`DROP TABLE IF EXISTS ${q('UiTeam')}`);
    await run(`CREATE TABLE ${q('UiTeam')} (${q('id')} ${pk}, ${q('name')} VARCHAR(100) NULL)`);
    await run(`CREATE TABLE ${q('UiEvent')} (${q('id')} ${pk}, ${q('action')} VARCHAR(100) NOT NULL, ${q('ref')} VARCHAR(100) NULL, `
        + `${q('kind')} VARCHAR(100) NOT NULL, ${q('level')} INTEGER NULL, ${q('ok')} ${bool} NULL, ${q('label')} VARCHAR(100) NULL, `
        + `${q('stamp')} VARCHAR(100) NULL, ${q('team_id')} INTEGER NULL)`);
    await run(`CREATE UNIQUE INDEX ${q('ux_uievent_ref')} ON ${q('UiEvent')} (${q('ref')})`);
    return ctx;
}

const count = (ctx) => ctx.UiEvent.count();
const trackerState = (ctx) => ({ size: ctx.__trackedEntitiesMap.size, dirty: ctx.__dirtyEntities.size, hasChanges: ctx.hasChanges() });

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`[${eng.name}] insert() returns the stored row with its new id, model columns only`, { skip }, async () => {
        const ctx = await fresh(eng);
        const row = await ctx.UiEvent.insert({ action: 'login', ref: 'r1', kind: 'audit', ok: true, label: '  padded  ' });
        assert.equal(typeof row.id, 'number');
        assert.ok(row.id > 0);
        assert.equal(row.action, 'login');
        assert.equal(row.ref, 'r1');
        assert.equal(row.level, 3, 'declared default applied');
        assert.equal(row.ok, true);
        assert.equal(row.label, 'padded', '.set() applied');
        assert.equal(row.stamp, 'hooked', 'beforeSave hook ran');
        assert.equal(row.team_id, null, 'foreign-key columns are in the row');
        assert.equal(typeof row.toObject, 'undefined', 'a plain object');
        assert.equal(row.UiTeam, undefined, 'no navigation');
        const second = await ctx.UiEvent.insert({ action: 'logout', kind: 'audit', team_id: 5 });
        assert.equal(second.id, row.id + 1);
        assert.equal(Number(second.team_id), 5, 'a belongsTo foreign-key column is accepted');
        assert.equal(await count(ctx), 2);
        assert.deepEqual(trackerState(ctx), { size: 0, dirty: 0, hasChanges: false });
    });

    test(`[${eng.name}] a pending tracked add() on the same context stays pending and unsaved`, { skip }, async () => {
        const ctx = await fresh(eng);
        const pending = ctx.UiEvent.new();
        pending.action = 'pending';
        pending.kind = 'audit';
        pending.ref = 'p1';
        ctx.UiEvent.add(pending);
        const before = trackerState(ctx);
        const row = await ctx.UiEvent.insert({ action: 'audit-write', kind: 'audit', ref: 'a1' });
        assert.ok(row.id > 0);
        assert.deepEqual(trackerState(ctx), before);
        assert.equal(pending.__state, 'insert');
        assert.equal(ctx.hasChanges(), true);
        const other = await fresh2(ctx);
        assert.deepEqual((await other.UiEvent.toList()).map(r => r.action), ['audit-write'], 'the pending row was not saved early');
        await ctx.saveChanges();
        assert.deepEqual((await other.UiEvent.orderBy('e => e.id').toList()).map(r => r.action), ['audit-write', 'pending']);
    });

    test(`[${eng.name}] a bad pending row elsewhere does not fail insert()`, { skip }, async () => {
        const ctx = await fresh(eng);
        const bad = ctx.UiEvent.new();
        bad.kind = 'audit';            // no action: saveChanges() would refuse it
        ctx.UiEvent.add(bad);
        const row = await ctx.UiEvent.insert({ action: 'fine', kind: 'audit' });
        assert.equal(row.action, 'fine');
        await assert.rejects(() => ctx.saveChanges(), /action is a required Field/);
    });

    test(`[${eng.name}] a failing insert throws and leaves the tracker as it was`, { skip }, async () => {
        const ctx = await fresh(eng);
        const pending = ctx.UiEvent.new();
        pending.action = 'pending';
        pending.kind = 'audit';
        ctx.UiEvent.add(pending);
        const before = trackerState(ctx);
        // masterrecord's own required-field check (as add() + saveChanges())
        await assert.rejects(() => ctx.UiEvent.insert({ kind: 'audit' }), /UiEvent column action is a required Field/);
        // the driver's NOT NULL, thrown as the driver raised it (a null is left
        // out of the INSERT, as with add(), so the column's DB default would apply)
        const notNull = await ctx.UiEvent.insert({ action: 'x', kind: null }).then(() => null, e => e);
        assert.ok(notNull, 'NOT NULL violation throws');
        assert.match(String(notNull.code), { sqlite: /SQLITE_CONSTRAINT_NOTNULL/, mysql: /ER_NO_DEFAULT_FOR_FIELD|ER_BAD_NULL_ERROR/, postgres: /^23502$/ }[eng.name]);
        // unique violation, as the driver raised it (callers check its code)
        await ctx.UiEvent.insert({ action: 'first', kind: 'audit', ref: 'dup' });
        const dup = await ctx.UiEvent.insert({ action: 'second', kind: 'audit', ref: 'dup' }).then(() => null, e => e);
        assert.ok(dup, 'unique violation throws');
        assert.match(String(dup.code), { sqlite: /SQLITE_CONSTRAINT_UNIQUE/, mysql: /ER_DUP_ENTRY/, postgres: /^23505$/ }[eng.name]);
        assert.deepEqual(trackerState(ctx), before);
        assert.equal(pending.__state, 'insert');
        assert.equal(await count(ctx), 1);
    });

    test(`[${eng.name}] inside a transaction: joins it, gone on rollback, kept on commit`, { skip }, async () => {
        const ctx = await fresh(eng);
        await assert.rejects(() => ctx.transaction(async (tx) => {
            const row = await tx.UiEvent.insert({ action: 'rolled-back', kind: 'audit' });
            assert.ok(row.id > 0);
            assert.equal(await tx.UiEvent.count(), 1, 'visible inside the transaction');
            throw new Error('abort');
        }), /abort/);
        assert.equal(await count(ctx), 0);

        await ctx.transaction(async (tx) => {
            await tx.UiEvent.insert({ action: 'kept', kind: 'audit', ref: 'k' });
            // a failed insert the caller catches does not abort the transaction (savepoint)
            await assert.rejects(() => tx.UiEvent.insert({ action: 'dup', kind: 'audit', ref: 'k' }));
            await tx.UiEvent.insert({ action: 'after', kind: 'audit' });
        });
        assert.deepEqual((await ctx.UiEvent.asNoTracking().orderBy('e => e.id').toList()).map(r => r.action), ['kept', 'after']);
        assert.deepEqual(trackerState(ctx), { size: 0, dirty: 0, hasChanges: false });
    });

    test(`[${eng.name}] insert() refuses a key that is not a column`, { skip }, async () => {
        const ctx = await fresh(eng);
        await assert.rejects(() => ctx.UiEvent.insert({ action: 'x', nope: 1 }), /insert — 'nope' is not a column of UiEvent/);
        await assert.rejects(() => ctx.UiEvent.insert({ action: 'x', beforeSave: 1 }), /'beforeSave' is not a column of UiEvent/);
        await assert.rejects(() => ctx.UiEvent.insert(null), /expects an object or an array of objects/);
        await assert.rejects(() => ctx.UiEvent.where('e => e.id == $$', 1).insert({ action: 'x' }), /goes on the dbset itself/);
        // array rows are all checked before anything is written
        await assert.rejects(() => ctx.UiEvent.insert([{ action: 'a', kind: 'k' }, { action: 'b', nope: 1 }]), /'nope' is not a column/);
        assert.equal(await count(ctx), 0);
    });

    test(`[${eng.name}] array form inserts in order, all or nothing`, { skip }, async () => {
        const ctx = await fresh(eng);
        assert.deepEqual(await ctx.UiEvent.insert([]), []);
        const rows = await ctx.UiEvent.insert([{ action: 'a', kind: 'k' }, { action: 'b', kind: 'k', level: 9 }, { action: 'c', kind: 'k' }]);
        assert.equal(rows.length, 3);
        assert.deepEqual(rows.map(r => r.action), ['a', 'b', 'c']);
        assert.deepEqual(rows.map(r => r.level), [3, 9, 3]);
        assert.ok(rows[0].id < rows[1].id && rows[1].id < rows[2].id);
        // a failure part-way leaves none of the batch behind
        await assert.rejects(() => ctx.UiEvent.insert([{ action: 'd', kind: 'k', ref: 'same' }, { action: 'e', kind: 'k', ref: 'same' }]));
        assert.equal(await count(ctx), 3);
        // a class instance is accepted too; its unset fields are skipped
        const ev = new UiEvent();
        ev.action = 'instance';
        ev.kind = 'k';
        const one = await ctx.UiEvent.insert(ev);
        assert.equal(one.action, 'instance');
        assert.deepEqual(trackerState(ctx), { size: 0, dirty: 0, hasChanges: false });
    });
}

// A second context on the same database, to read what is really committed.
async function fresh2(ctx) {
    const other = new ctx.constructor();
    if (other._ensureReady) await other._ensureReady();
    return other;
}

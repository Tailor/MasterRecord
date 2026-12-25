/**
 * 1.62.0: read-only transactions and { lock: 'write' }, advisoryLock({ wait }), rows() of a table without a class,
 * isSameAs(), databaseExists(), a database that cannot be created, a context closed while it connects, connections
 * that do not keep the process running, and a warning that is said once.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const entry = new URL('../../MasterRecord.js', import.meta.url);
const { default: masterrecord } = await import(entry);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-helpers-'));
process.env.master = process.env.master || 'testing';
after(async () => { await masterrecord.context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

class DhNote {
    id(db) { db.integer().primary().auto(); }
    body(db) { db.string().nullable(); }
    rank(db) { db.integer().default(0); }
}

const own = (target, name) => target && { ...target, database: `mr_${name}_${process.pid}` };
const ENGINES = [
    { name: 'sqlite', envVar: '', target: (name) => ({ type: 'sqlite', connection: path.join(root, `${name}.sqlite3`) }) },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: (name) => own(mysqlTarget(), name) },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: (name) => own(postgresTarget(), name) },
];
const contextOn = (settings, models = [DhNote]) => class helpersContext extends masterrecord.context {
    constructor() { super(); this.env({ ...settings }); for (const model of models) this.dbset(model); }
};

for (const eng of ENGINES) {
    const settings = eng.target('helpers');
    const skip = settings ? false : `set ${eng.envVar} to run`;
    const it = (name, use) => test(`${eng.name}: ${name}`, { skip, timeout: 60000 }, async () => {
        const Context = contextOn(settings);
        const ctx = new Context();
        await ctx.database.ensureCreated();
        try {
            await ctx.DhNote.insert([{ body: 'a', rank: 3 }, { body: 'b', rank: 1 }, { rank: 2 }]);
            await use(ctx, Context);
        } finally {
            await ctx.database.ensureDeleted();
            await ctx.close();
        }
    });

    it("on('writing') is asked before every write, and an error of it stops the write", async (ctx, Context) => {
        const asked = [];
        let isHeld = true;
        const off = ctx.on('writing', async ({ context, kind, tables }) => {
            assert.equal(context, ctx);
            assert.equal(await ctx.DhNote.where('n => n.id > $$', 0).exists(), true, 'the handler reads with the same context');
            await ctx.DhNote.where('n => n.id == $$', -1).executeUpdate({ rank: 0 });     // and a write of its own does not ask again
            asked.push(`${kind} ${tables}`);
            if (!isHeld) throw new Error('the lease is gone');
        });
        const row = ctx.DhNote.new();
        row.body = 'saved';
        const writes = {
            saveChanges: () => ctx.saveChanges(),
            insert: () => ctx.DhNote.insert([{ body: 'i' }, { body: 'j' }]),
            upsert: () => ctx.DhNote.upsert({ id: 77, body: 'u' }, { on: ['id'] }),
            executeUpdate: () => ctx.DhNote.where('n => n.id == $$', 1).executeUpdate({ rank: 8 }),
            bulkUpdate: () => ctx.bulkUpdate('DhNote', [{ id: 1, rank: 5 }, { id: 2, rank: 6 }]),
            executeDelete: () => ctx.DhNote.where('n => n.id == $$', 3).executeDelete({ returning: ['n => n.id'] }),
            bulkDelete: () => ctx.bulkDelete('DhNote', [2]),
        };
        const all = () => ctx.DhNote.orderBy('n => n.id').pick('n => n.id', 'n => n.body', 'n => n.rank').toList();
        const before = await all();
        isHeld = false;
        for (const [kind, write] of Object.entries(writes)) {
            await assert.rejects(write(), /the lease is gone/, kind);
            assert.deepEqual(asked.splice(0), [`${kind} DhNote`]);
        }
        await assert.rejects(ctx.transaction(() => writes.executeUpdate()), /the lease is gone/);
        asked.length = 0;
        assert.deepEqual(await all(), before, 'nothing was written');
        isHeld = true;
        for (const [kind, write] of Object.entries(writes)) {
            await write();
            assert.deepEqual(asked.splice(0), [`${kind} DhNote`]);
        }
        assert.notDeepEqual(await all(), before);
        // Two writes at the same time are each asked for, and another context has its own handlers.
        await Promise.all([writes.executeUpdate(), writes.executeUpdate()]);
        assert.equal(asked.splice(0).length, 2);
        const other = new Context();
        await other.DhNote.insert({ body: 'other' });
        await other.close();
        off();
        await writes.executeUpdate();
        assert.deepEqual(asked, []);
    });

    it('a hook and an event of a save write with the same context, as part of the save', async (ctx, Context) => {
        // Until 1.62.0 each of these waited forever: the save for the hook, and the hook for the save.
        class DhRow {
            id(db) { db.integer().primary().auto(); }
            body(db) { db.string().nullable(); }
            async beforeSave() { await DhRow.acts.beforeSave?.(this); }
            async afterSave() { await DhRow.acts.afterSave?.(this); }
            async beforeDelete() { await DhRow.acts.beforeDelete?.(this); }
        }
        DhRow.acts = {};
        const Both = contextOn(settings, [DhNote, DhRow]);
        const both = new Both();
        await both.database.ensureDeleted();
        const db = new Both();
        await db.database.ensureCreated();
        try {
            const notes = () => db.DhNote.orderBy('n => n.id').pluck('body');
            const writes = {
                insert: () => db.DhNote.insert({ body: 'a' }),
                two: () => Promise.all([db.DhNote.insert([{ body: 'a' }, { body: 'b' }]), db.DhNote.insert([{ body: 'a' }, { body: 'b' }])]),
                transaction: () => db.transaction(() => db.DhNote.insert({ body: 'a' })),
                update: () => db.DhNote.where('n => n.id > $$', 0).executeUpdate({ rank: { increment: 1 } }),
            };
            const added = { insert: 1, two: 4, transaction: 1, update: 0 };
            for (const [kind, write] of Object.entries(writes)) {
                for (const when of ['beforeSave', 'afterSave', 'beforeDelete']) {
                    const count = await db.DhNote.count();
                    const row = db.DhRow.new();
                    row.body = when;
                    if (when === 'beforeDelete') { await db.saveChanges(); db.DhRow.remove(row); }
                    DhRow.acts = { [when]: write };
                    await db.saveChanges();
                    DhRow.acts = {};
                    assert.equal(await db.DhNote.count(), count + added[kind], `${when}: ${kind}`);
                }
                for (const event of ['savingChanges', 'savedChanges', 'writing']) {
                    const count = await db.DhNote.count();
                    let isFirst = true;
                    const off = db.on(event, async () => { if (isFirst) { isFirst = false; await write(); } });
                    db.DhRow.new().body = event;
                    await db.saveChanges();
                    off();
                    assert.equal(await db.DhNote.count(), count + added[kind], `${event}: ${kind}`);
                }
            }
            // What a hook wrote goes with the save when that fails.
            const before = await notes();
            DhRow.acts = { beforeSave: writes.insert, afterSave: () => { throw new Error('no'); } };
            db.DhRow.new().body = 'fails';
            await assert.rejects(db.saveChanges(), /no/);
            DhRow.acts = {};
            assert.deepEqual(await notes(), before);
            db.clearChangeTracker();
            // The rows of the save itself would be written twice.
            DhRow.acts = { beforeSave: () => db.saveChanges() };
            db.DhRow.new().body = 'again';
            await assert.rejects(db.saveChanges(), /its rows are being written/);
            DhRow.acts = {};
            await db.saveChanges();
            assert.equal(await db.DhRow.where('r => r.body == $$', 'again').count(), 1);
            // Meanwhile the others wait for their turn, and get it.
            DhRow.acts = { beforeSave: async () => { await new Promise(done => setTimeout(done, 20)); await writes.insert(); } };
            const other = new Both();
            db.DhRow.new().body = 'slow';
            await Promise.all([db.saveChanges(), other.DhNote.insert([{ body: 'o' }, { body: 'p' }]), other.transaction(() => other.DhNote.insert({ body: 'q' }))]);
            DhRow.acts = {};
            assert.equal(await db.DhNote.count(), before.length + 4);
            await other.close();
        } finally {
            DhRow.acts = {};
            await both.close();
            await db.close();
        }
    });

    it('a read-only transaction reads and does not write', async (ctx) => {
        const read = await ctx.transaction(() => ctx.DhNote.count(), { readOnly: true, isolation: 'repeatable read' });
        assert.equal(read, 3);
        await assert.rejects(ctx.transaction(() => ctx.DhNote.executeUpdate({ rank: 9 }), { readOnly: true }), /read.?only/i);
        // The connection writes again after it, and after one that failed.
        await ctx.DhNote.executeUpdate({ rank: { increment: 1 } });
        assert.equal(await ctx.DhNote.sum('rank'), 9);
        await assert.rejects(ctx.transaction(() => 1, { readOnly: true, lock: 'write' }), /takes no \{ lock \}/);
        await assert.rejects(ctx.transaction(() => 1, { readOnly: 'yes' }), /true or false/);
    });

    it("{ lock: 'write' } is accepted everywhere", async (ctx) => {
        await ctx.transaction(async () => {
            const note = await ctx.DhNote.where('n => n.body == $$', 'a').forUpdate().single();
            note.rank = 10;
            await ctx.saveChanges();
        }, { lock: 'write' });
        assert.equal(await ctx.DhNote.max('rank'), 10);
        if (!ctx.isSQLite) await assert.rejects(ctx.transaction(() => 1, { lock: 'immediate' }), /SQLite only/);
    });

    it('advisoryLock() can give up', async (ctx) => {
        await ctx.transaction(async () => {
            assert.equal(await ctx.database.advisoryLock('nightly'), true);
            assert.equal(await ctx.database.advisoryLock('nightly', { wait: 0 }), true);
        });
        await assert.rejects(ctx.transaction(() => ctx.database.advisoryLock('x', { wait: -1 })), /milliseconds/);
        if (ctx.isSQLite) return;
        // Somebody else holds it, on a connection of their own.
        const Other = contextOn({ ...settings, user: settings.user, port: String(settings.port) + ' ' });
        const other = new Other();
        await other._ensureReady();
        assert.equal(await ctx.database.isSameAs(other), false);
        try {
            await other.transaction(async () => {
                assert.equal(await other.database.advisoryLock('nightly'), true);
                const started = Date.now();
                assert.equal(await ctx.transaction(() => ctx.database.advisoryLock('nightly', { wait: 0 })), false);
                assert.equal(await ctx.transaction(() => ctx.database.advisoryLock('nightly', { wait: 200 })), false);
                assert.ok(Date.now() - started >= 200);
            });
            assert.equal(await ctx.transaction(() => ctx.database.advisoryLock('nightly', { wait: 1000 })), true);
        } finally { await other.close(); }
    });

    it('rows() reads a table that no class describes', async (ctx, Context) => {
        const schema = new masterrecord.schema(Context);
        await schema.createTable({ __name: 'old_people', id: { name: 'id', type: 'integer', primary: true }, name: { name: 'name', type: 'string', nullable: true } });
        const Old = contextOn(settings, [class old_people { id(db) { db.integer().primary(); } name(db) { db.string().nullable(); } }]);
        const old = new Old();
        await old.old_people.insert([{ id: 1, name: 'ann' }, { id: 2, name: 'bob' }, { id: 3 }]);
        await old.close();
        await schema.context.close();
        const names = async (options) => (await ctx.database.rows('old_people', options)).map((r) => r.id);
        assert.deepEqual(await names({ orderBy: 'id desc' }), [3, 2, 1]);
        assert.deepEqual(await names({ where: { name: ['ann', 'bob'] }, orderBy: ['name desc', 'id'], take: 1 }), [2]);
        assert.deepEqual(await names({ where: { name: null } }), [3]);
        assert.deepEqual({ ...(await ctx.database.rows('old_people', { columns: ['name'], where: { id: 1 } }))[0] }, { name: 'ann' });
        await assert.rejects(ctx.database.rows('old_people', { where: { 'id = 1 --': 1 } }), /is not a column/);
        await assert.rejects(ctx.database.rows('nowhere'), /no such table/);
    });

    it('isSameAs() and databaseExists()', async (ctx, Context) => {
        const second = new Context();
        const other = new (contextOn(eng.target('elsewhere')))();
        try {
            assert.equal(await ctx.database.isSameAs(second), true);
            assert.equal(await ctx.database.databaseExists(), true);
            if (!ctx.isSQLite) assert.equal(await other.database.databaseExists(), false);
            await other.database.ensureCreated();
            assert.equal(await ctx.database.isSameAs(other), false);
        } finally {
            await second.close();
            await other.database.ensureDeleted();
        }
        assert.equal(await other.database.databaseExists(), false);
    });

    it('a context that is closed while it connects is closed', async (ctx, Context) => {
        // No other context has these settings, so it makes a connection of its own.
        const Alone = ctx.isSQLite ? Context : contextOn({ ...settings, port: `${settings.port}  ` });
        const early = new Alone();
        await early.close();
        await assert.rejects(early.DhNote.count(), /context is closed/);
        assert.equal(early._SQLEngine, null);
        assert.equal(await ctx.DhNote.count(), 3);
    });

    it('createIndex() on an index that is there', async (ctx, Context) => {
        const schema = new masterrecord.schema(Context);
        try {
            for (let i = 0; i < 2; i++) {
                await schema.createIndex({ tableName: 'DhNote', columnName: 'rank', indexName: 'idx_note_rank' });
                await schema.createCompositeIndex({ tableName: 'DhNote', columns: ['rank', 'body'], indexName: 'idx_note_both' });
                await schema.createCompositeIndex({ tableName: 'DhNote', columns: [{ column: 'body', ifNull: '' }, 'id'], indexName: 'idx_note_text', unique: true });
            }
            const names = (await ctx.database.listIndexes('DhNote')).map((i) => i.name);
            for (const name of ['idx_note_rank', 'idx_note_both', 'idx_note_text']) assert.ok(names.includes(name), name);
        } finally { await schema.context.close(); }
    });

    it('a value of another kind is said once', async (ctx) => {
        // It is said once in a process, so each engine has a class of its own here.
        const name = `DhMixed_${eng.name}`;
        const mixed = new (contextOn(settings, [{ [name]: class { id(db) { db.integer().primary().auto(); } body(db) { db.string(); } } }[name]]))();
        const schema = new masterrecord.schema(mixed.constructor);
        await schema.createTable(mixed.__entities[0]);
        await schema.context.close();
        const said = [];
        masterrecord.configureLogging({ logger: { debug() {}, info() {}, warn: (line) => said.push(line), error() {} } });
        try { await mixed[name].insert([{ body: 5 }, { body: 6 }]); await mixed[name].insert({ body: 7 }); } finally { masterrecord.configureLogging({ logger: null }); }
        assert.deepEqual((await mixed[name].pluck('body')).sort(), ['5', '6', '7']);
        const own = said.filter((line) => line.includes(`${name}.body`));
        assert.equal(own.length, ctx.isPostgres ? 0 : 1, own.join('\n'));
        assert.doesNotMatch(own.join(''), /[567]/);
        await mixed.close();
    });

    test(`${eng.name}: the process ends though nobody closed the pool`, { skip, timeout: 60000 }, async () => {
        const script = path.join(root, `ends-${eng.name}.mjs`);
        const target = eng.target('ends');
        fs.writeFileSync(script, `
            const { default: masterrecord } = await import(${JSON.stringify(entry.href)});
            class DhNote { id(db) { db.integer().primary().auto(); } rank(db) { db.integer(); } }
            class endsContext extends masterrecord.context { constructor() { super(); this.env(${JSON.stringify(target)}); this.dbset(DhNote); } }
            const ctx = new endsContext();
            await ctx.database.ensureCreated();
            for (let i = 0; i < 3; i++) await ctx.DhNote.insert({ rank: i });
            await Promise.all([1, 2, 3, 4].map(() => ctx.DhNote.count()));
            await ctx.transaction(async () => { await new Promise((r) => setTimeout(r, 1200)); await ctx.DhNote.insert({ rank: 9 }); });
            console.log('rows ' + await ctx.DhNote.count());
            if (process.argv[2] === 'close') { await ctx.close(); const late = new endsContext(); await late.close(); }
        `);
        try {
            for (const how of ['close', 'open']) {
                const started = Date.now();
                const { stdout } = await promisify(execFile)(process.execPath, [script, how], { timeout: 20000, cwd: path.dirname(fileURLToPath(entry)) });
                assert.match(stdout, /rows \d/);
                assert.ok(Date.now() - started < 8000, `${how}: ${Date.now() - started} ms`);
            }
        } finally {
            const ctx = new (contextOn(target))();
            await ctx.database.ensureDeleted();
        }
    });
}

test('sqlite: a file opened read-only', async () => {
    const connection = path.join(root, 'readonly.sqlite3');
    const writer = new (contextOn({ type: 'sqlite', connection }))();
    await writer.database.ensureCreated();
    await writer.DhNote.insert({ body: 'kept' });
    const reader = new (contextOn({ type: 'sqlite', connection, readonly: true }))();
    assert.equal(await reader.database.isSameAs(writer), false);
    assert.equal((await reader.DhNote.single()).body, 'kept');
    await assert.rejects(reader.DhNote.insert({ body: 'new' }), /readonly/);
    await writer.DhNote.insert({ body: 'more' });
    assert.equal(await reader.DhNote.count(), 2);
    await reader.close();
    await writer.close();
    const missing = path.join(root, 'nowhere', 'missing.sqlite3');
    assert.throws(() => new (contextOn({ type: 'sqlite', connection: missing, readonly: true }))());
    assert.equal(fs.existsSync(path.dirname(missing)), false);
});

test('a database that the server refuses to make is an error', { skip: postgresTarget() ? false : 'set MR_TEST_PG_URL to run' }, async () => {
    const Refused = contextOn({ ...postgresTarget(), user: 'nobody_here', database: `mr_refused_${process.pid}` });
    await assert.rejects(new Refused().database.ensureCreated(), /nobody_here|authentication/);
    await assert.rejects(new masterrecord.schema(Refused).createDatabase(), /nobody_here|authentication/);
});

test('postgres: a connection that is lost inside a transaction does not end the process', { skip: postgresTarget() ? false : 'set MR_TEST_PG_URL to run', timeout: 30000 }, async () => {
    const settings = own(postgresTarget(), 'lost');
    const Context = contextOn(settings);
    const ctx = new Context();
    await ctx.database.ensureCreated();
    const admin = new Context();
    try {
        await assert.rejects(ctx.transaction(async () => {
            const [{ pid }] = await ctx.query('SELECT pg_backend_pid() AS pid');
            const { default: pg } = await import('pg');
            const killer = new pg.Client({ ...postgresTarget() });
            await killer.connect();
            await killer.query('SELECT pg_terminate_backend($1)', [pid]);
            await killer.end();
            await new Promise((resolve) => { setTimeout(resolve, 200); });
            await ctx.DhNote.count();
        }));
        assert.equal(await ctx.DhNote.count(), 0, 'the next one gets a new connection');
    } finally {
        await admin.close();
        await ctx.database.ensureDeleted();
    }
});

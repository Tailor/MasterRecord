/**
 * db.set() on a new row, on every engine: a nullable column's setter runs like a
 * required column's, once for each value, and like it does for an update.
 *
 * Up to 1.49.0 an insert ran it only for notNullable() columns. A nullable
 * integer with a true/false setter kept `false`: SQLite turned it into 0, so
 * nothing showed, and PostgreSQL refused the row.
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

const { default: context } = await import('../../context.js');

after(() => context.closeAll());

const flag = (v) => (v ? 1 : 0);
const isOn = (v) => v === 1 || v === '1';
const calls = [];                                   // what the `seen` setter was given
const mark = (v) => (v === null || v === undefined ? v : `${v}!`);   // not idempotent: twice shows as "!!"

class SiOwner {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().nullable(); }
    pinned(db) { db.integer().default(0); db.get(isOn); db.set(flag); }
    SiRow(db) { db.hasMany('SiRow'); }
}

class SiRow {
    id(db) { db.integer().primary().auto(); }
    a(db) { db.integer().default(0); db.set(() => 7); }
    b(db) { db.integer().notNullable().default(0); db.set(() => 8); }
    favorite(db) { db.integer().default(0); db.get(isOn); db.set(flag); }       // OpenBook's Dashboard.favorite
    active(db) { db.integer().default(1); db.get(isOn); db.set(flag); }
    plain(db) { db.integer().nullable(); db.set(flag); }
    seen(db) { db.string().nullable(); db.set((v) => { calls.push(v); return v; }); }
    note(db) { db.string().nullable(); db.set(mark); }
    title(db) { db.string().notNullable(); db.set((v) => mark(v ?? 'untitled')); }
    tags(db) { db.text().nullable(); db.get((v) => (v ? JSON.parse(v) : [])); db.set((v) => JSON.stringify(v)); }
    level(db) { db.integer().notNullable(); db.get((v) => v ?? 5); db.set((v) => v ?? 6); }
    bytes(db) { db.binary().nullable(); db.set((v) => v); }
    ref(db) { db.string().nullable(); }             // unique in the table
    SiOwner(db) { db.belongsTo('SiOwner', 'owner_id').nullable(); }
}

class SiKey {
    code(db) { db.string().primary(); db.set((v) => String(v).toUpperCase()); }
    n(db) { db.integer().nullable(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-set-insert-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function fresh(eng) {
    const master = `setinsert_${eng.name}`;
    const ctxName = `SetInsertCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(SiOwner); this.dbset(SiRow); this.dbset(SiKey); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    for (const t of ['SiRow', 'SiOwner', 'SiKey']) await run(`DROP TABLE IF EXISTS ${q(t)}`);
    await run(`CREATE TABLE ${q('SiOwner')} (${q('id')} ${pk}, ${q('name')} VARCHAR(100) NULL, ${q('pinned')} INTEGER NULL)`);
    await run(`CREATE TABLE ${q('SiRow')} (${q('id')} ${pk}, ${['a', 'favorite', 'active', 'plain', 'owner_id'].map(c => `${q(c)} INTEGER NULL`).join(', ')}, `
        + `${q('b')} INTEGER NOT NULL, ${q('level')} INTEGER NOT NULL, `
        + `${q('bytes')} ${eng.name === 'postgres' ? 'BYTEA' : 'BLOB'} NULL, ${['seen', 'note', 'ref'].map(c => `${q(c)} VARCHAR(100) NULL`).join(', ')}, `
        + `${q('title')} VARCHAR(100) NOT NULL, ${q('tags')} TEXT NULL)`);
    await run(`CREATE UNIQUE INDEX ${q('ux_sirow_ref')} ON ${q('SiRow')} (${q('ref')})`);
    await run(`CREATE TABLE ${q('SiKey')} (${q('code')} VARCHAR(100) PRIMARY KEY, ${q('n')} INTEGER NULL)`);
    calls.length = 0;
    /** The rows as the table holds them: no getters. */
    ctx.stored = async (table = 'SiRow') => {
        const sql = `SELECT * FROM ${q(table)} ORDER BY 1`;
        return eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(sql).all() : ctx.query(sql);
    };
    return ctx;
}

const quietly = async (fn) => {
    const error = console.error;
    console.error = () => {};
    try { return await fn(); } finally { console.error = error; }
};

/** Every way to write new rows. Each takes the rows' values and saves them. */
const WAYS = {
    'new()': async (ctx, rows) => { for (const r of rows) Object.assign(ctx.SiRow.new(), r); await ctx.saveChanges(); },
    'add()': async (ctx, rows) => { for (const r of rows) ctx.SiRow.add(Object.assign(new SiRow(), r)); await ctx.saveChanges(); },
    'insert()': async (ctx, rows) => { await ctx.SiRow.insert(rows); },
    'bulkCreate()': async (ctx, rows) => { await ctx.bulkCreate('SiRow', rows); },
    'hasMany children': async (ctx, rows) => {
        ctx.SiOwner.add(Object.assign(new SiOwner(), { name: 'parent', SiRow: rows.map(r => ({ ...r })) }));
        await ctx.saveChanges();
    },
};

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    for (const [way, write] of Object.entries(WAYS)) {
        for (const n of [1, 3]) {
            const rows = (values) => Array.from({ length: n }, () => ({ ...values }));

            test(`[${eng.name}] ${way} × ${n}: a nullable column's setter runs, as a required one's does`, { skip }, async () => {
                const ctx = await fresh(eng);
                await write(ctx, rows({ a: false, b: false, favorite: false, active: false, plain: true }));
                const stored = await ctx.stored();
                assert.equal(stored.length, n);
                for (const r of stored) {
                    assert.deepEqual([r.a, r.b, r.favorite, r.active, r.plain], [7, 8, 0, 0, 1]);
                }
            });

            test(`[${eng.name}] ${way} × ${n}: each value is converted once`, { skip }, async () => {
                const ctx = await fresh(eng);
                await write(ctx, rows({ note: 'n', title: 't', tags: ['x', 'y'], seen: 's' }));
                for (const r of await ctx.stored()) {
                    assert.deepEqual([r.note, r.title, r.tags, r.seen], ['n!', 't!', '["x","y"]', 's']);
                }
                assert.deepEqual(calls, Array(n).fill('s'), 'one call for each row');
                for (const r of await ctx.SiRow.toList()) assert.deepEqual(r.tags, ['x', 'y']);
            });

            test(`[${eng.name}] ${way} × ${n}: a column nobody gave a value stays NULL, a default goes through the setter`, { skip }, async () => {
                const ctx = await fresh(eng);
                await write(ctx, rows({ ref: null }));
                for (const r of await ctx.stored()) {
                    assert.deepEqual([r.plain, r.seen, r.note, r.tags], [null, null, null, null], 'nothing given, nothing written');
                    assert.deepEqual([r.a, r.b], [7, 8], 'the setter gets the default');
                    assert.deepEqual([r.favorite, r.active], [0, 1], "the default, not the getter's answer for an unset field");
                    assert.equal(r.title, 'untitled!', 'a required column\'s setter still supplies a missing value');
                }
                assert.deepEqual(calls, [], 'not called');
            });

            test(`[${eng.name}] ${way} × ${n}: null reaches the setter, as in an update`, { skip }, async () => {
                const ctx = await fresh(eng);
                await write(ctx, rows({ plain: null, seen: null }));
                assert.deepEqual(calls, Array(n).fill(null));
                const inserted = await ctx.stored();
                for (const r of await ctx.SiRow.toList()) { r.plain = null; r.seen = null; }
                await ctx.saveChanges();
                const updated = await ctx.stored();
                assert.deepEqual(inserted.map(r => [r.plain, r.seen]), Array(n).fill([0, null]));
                assert.deepEqual(updated, inserted);
            });
        }
    }

    test(`[${eng.name}] the saved row reads as it does when loaded, and a later edit is converted once`, { skip }, async () => {
        const ctx = await fresh(eng);
        const row = Object.assign(new SiRow(), { favorite: true, note: 'n', tags: ['x'] });
        ctx.SiRow.add(row);
        await ctx.saveChanges();
        const loaded = await ctx.SiRow.asNoTracking().first();
        for (const r of [row, loaded]) assert.deepEqual([r.favorite, r.active, r.note, r.tags, r.plain ?? null], [true, true, 'n!', ['x'], null]);
        row.note = 'm';
        await ctx.saveChanges();
        assert.equal((await ctx.stored())[0].note, 'm!');
    });

    for (const [how, make] of Object.entries({
        'new()': (ctx, v) => Object.assign(ctx.SiRow.new(), v),
        'add()': (ctx, v) => { const r = Object.assign(new SiRow(), v); ctx.SiRow.add(r); return r; },
    })) {
        test(`[${eng.name}] ${how}: a save that failed and is tried again converts once`, { skip }, async () => {
            const ctx = await fresh(eng);
            await ctx.SiRow.insert({ ref: 'taken' });
            const rows = ['one', 'taken'].map(ref => make(ctx, { ref, note: 'n', title: 't', favorite: true, tags: ['x'] }));
            // The batch fails, the row-by-row fallback fails too, and everything is rolled back.
            await quietly(() => assert.rejects(() => ctx.saveChanges()));
            assert.equal((await ctx.stored()).length, 1);
            rows[1].ref = 'two';
            await ctx.saveChanges();
            const stored = (await ctx.stored()).slice(1);
            assert.deepEqual(stored.map(r => [r.ref, r.note, r.title, r.favorite, r.tags]),
                [['one', 'n!', 't!', 1, '["x"]'], ['two', 'n!', 't!', 1, '["x"]']]);
        });
    }

    test(`[${eng.name}] a loaded row added again keeps its stored values`, { skip }, async () => {
        const ctx = await fresh(eng);
        await ctx.SiRow.insert({ note: 'n', title: 't', favorite: true, tags: ['x'] });
        const row = await ctx.SiRow.first();
        row.id = null;
        ctx.SiRow.add(row);
        await ctx.saveChanges();
        const [first, second] = await ctx.stored();
        assert.deepEqual({ ...second, id: 0 }, { ...first, id: 0 });
    });

    test(`[${eng.name}] an unsaved parent on a belongsTo is converted once`, { skip }, async () => {
        const ctx = await fresh(eng);
        ctx.SiRow.add(Object.assign(new SiRow(), { favorite: true, owner_id: Object.assign(new SiOwner(), { name: 'p', pinned: true }) }));
        await ctx.saveChanges();
        assert.deepEqual((await ctx.stored('SiOwner')).map(o => [o.name, o.pinned]), [['p', 1]]);
        assert.equal((await ctx.stored())[0].favorite, 1);
    });

    test(`[${eng.name}] a required column nobody gave a value: the setter gets what the row answers`, { skip }, async () => {
        const ctx = await fresh(eng);
        ctx.SiRow.new().title = 'new';
        await ctx.saveChanges();
        await ctx.SiRow.insert({ title: 'insert' });
        assert.deepEqual((await ctx.stored()).map(r => r.level), [5, 6], "a .new() row answers through its getter, a plain one with undefined");
    });

    test(`[${eng.name}] bytes given as a typed array are stored through a setter`, { skip }, async () => {
        const ctx = await fresh(eng);
        for (const write of Object.values(WAYS)) await write(ctx, [{ bytes: new Uint8Array([1, 2, 255]) }]);
        const stored = await ctx.stored();
        assert.equal(stored.length, Object.keys(WAYS).length);
        for (const r of stored) assert.deepEqual([...r.bytes], [1, 2, 255]);
    });

    test(`[${eng.name}] a key that is given goes through its setter`, { skip }, async () => {
        const ctx = await fresh(eng);
        ctx.SiKey.add(Object.assign(new SiKey(), { code: 'ab', n: 1 }));
        await ctx.saveChanges();
        Object.assign(ctx.SiKey.new(), { code: 'cd', n: 2 });
        await ctx.saveChanges();
        await ctx.SiKey.insert({ code: 'ef', n: 3 });
        assert.deepEqual((await ctx.stored('SiKey')).map(r => r.code), ['AB', 'CD', 'EF']);
    });

    test(`[${eng.name}] upsert() and executeUpdate() write values as given: no setter`, { skip }, async () => {
        const ctx = await fresh(eng);
        const row = { ref: 'r', a: 1, b: 2, level: 1, note: 'n', title: 't' };
        await ctx.SiRow.upsert(row, { on: ['ref'] });
        let [r] = await ctx.stored();
        assert.deepEqual([r.a, r.b, r.note, r.title], [1, 2, 'n', 't'], 'inserted');
        await ctx.SiRow.upsert({ ...row, a: 3, note: 'm' }, { on: ['ref'] });
        [r] = await ctx.stored();
        assert.deepEqual([r.a, r.note], [3, 'm'], 'updated');
        await ctx.SiRow.where('r => r.ref == $$', 'r').executeUpdate({ a: 4, note: 'k' });
        [r] = await ctx.stored();
        assert.deepEqual([r.a, r.note], [4, 'k']);
    });
}

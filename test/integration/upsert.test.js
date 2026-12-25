/**
 * upsert() and executeUpdate() update operations, the same rows on every engine.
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

// Close every pool the contexts opened, or the MySQL/PostgreSQL pools keep the process alive.
after(() => context.closeAll());
const { sql } = await import('../../QueryLanguage/rawSql.js');

class UpUsage {
    id(db) { db.integer().primary().auto(); }
    project_id(db) { db.integer(); }
    metric(db) { db.string(); }
    value(db) { db.bigint(); }
    peak(db) { db.integer().nullable(); }
    first_seen(db) { db.bigint().nullable(); }
    note(db) { db.string().nullable(); }
    active(db) { db.boolean(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-upsert-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function fresh(eng) {
    const master = `upsert_${eng.name}`;
    const ctxName = `UpsertCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(UpUsage); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const bool = eng.name === 'postgres' ? 'BOOLEAN' : 'INTEGER';
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    await run(`DROP TABLE IF EXISTS ${q('UpUsage')}`);
    await run(`CREATE TABLE ${q('UpUsage')} (${q('id')} ${pk}, ${q('project_id')} INTEGER NOT NULL, ${q('metric')} VARCHAR(100) NOT NULL, `
        + `${q('value')} BIGINT NOT NULL, ${q('peak')} INTEGER NULL, ${q('first_seen')} BIGINT NULL, ${q('note')} VARCHAR(255) NULL, ${q('active')} ${bool})`);
    await run(`CREATE UNIQUE INDEX ${q('ux_upusage')} ON ${q('UpUsage')} (${q('project_id')}, ${q('metric')})`);
    return ctx;
}

const rows = async (ctx) => (await ctx.UpUsage.orderBy('u => u.metric').toList())
    .map((r) => ({ metric: r.metric, value: Number(r.value), peak: r.peak === null ? null : Number(r.peak), first_seen: r.first_seen === null ? null : Number(r.first_seen), note: r.note, active: !!r.active }));

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`[${eng.name}] rows that come with their own ids: the next new row gets a free one (1.62.0)`, { skip }, async () => {
        const ctx = await fresh(eng);
        const row = (id, metric) => ({ id, project_id: 1, metric, value: 1, active: true });
        await ctx.UpUsage.upsert([row(1, 'a'), row(2, 'b'), row(40, 'c')], { on: ['id'] });
        assert.equal((await ctx.UpUsage.insert({ project_id: 1, metric: 'd', value: 1, active: true })).id, 41);
        await ctx.UpUsage.upsert([row(2, 'again')], { on: ['id'] });
        assert.equal((await ctx.UpUsage.insert({ project_id: 1, metric: 'e', value: 1, active: true })).id, 42, 'an older id moves nothing back');
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'f', value: 1, active: true }, { on: ['project_id', 'metric'] });
        assert.equal(await ctx.UpUsage.count(), 6, 'and one without an id is numbered as before');
    });

    test(`[${eng.name}] upsert inserts, then updates every non-key column by default`, { skip }, async () => {
        const ctx = await fresh(eng);
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'tokens', value: 10, peak: 3, first_seen: 100, note: 'a', active: true }, { on: ['project_id', 'metric'] });
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'tokens', value: 25, peak: 1, first_seen: 200, note: 'b', active: false }, { on: ['project_id', 'metric'] });
        assert.deepEqual(await rows(ctx), [{ metric: 'tokens', value: 25, peak: 1, first_seen: 200, note: 'b', active: false }]);
    });

    test(`[${eng.name}] update operations combine the new value with the stored one`, { skip }, async () => {
        const ctx = await fresh(eng);
        const opts = { on: ['project_id', 'metric'], update: { value: 'increment', peak: 'max', first_seen: 'min', note: 'ifNull' } };
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'tokens', value: 10, peak: 3, first_seen: 200, note: null, active: true }, opts);
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'tokens', value: 5, peak: 9, first_seen: 100, note: 'kept', active: false }, opts);
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'tokens', value: 1, peak: 4, first_seen: 300, note: 'ignored', active: false }, opts);
        // active is not in update:, so it keeps its first value
        assert.deepEqual(await rows(ctx), [{ metric: 'tokens', value: 16, peak: 9, first_seen: 100, note: 'kept', active: true }]);
    });

    test(`[${eng.name}] many rows in one call, some new, some there; a list of fields to update`, { skip }, async () => {
        const ctx = await fresh(eng);
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'a', value: 1, peak: null, first_seen: null, note: 'old', active: true }, { on: ['project_id', 'metric'] });
        await ctx.UpUsage.upsert([
            { project_id: 1, metric: 'a', value: 2, note: 'new' },
            { project_id: 1, metric: 'b', value: 3, note: 'b' },
            { project_id: 1, metric: 'c', value: 4, note: 'c' },
        ], { on: ['project_id', 'metric'], update: ['value'] });
        assert.deepEqual((await rows(ctx)).map((r) => [r.metric, r.value, r.note]), [['a', 2, 'old'], ['b', 3, 'b'], ['c', 4, 'c']]);
    });

    test(`[${eng.name}] update: false keeps the row that is there; fixed values and sql\`\``, { skip }, async () => {
        const ctx = await fresh(eng);
        const on = ['project_id', 'metric'];
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'a', value: 1, note: 'first' }, { on });
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'a', value: 99, note: 'second' }, { on, update: false });
        assert.deepEqual((await rows(ctx)).map((r) => [r.value, r.note]), [[1, 'first']]);
        await ctx.UpUsage.upsert({ project_id: 1, metric: 'a', value: 99 }, { on, update: { value: { increment: 10 }, note: { set: 'fixed' }, peak: sql`7` } });
        assert.deepEqual((await rows(ctx)).map((r) => [r.value, r.note, r.peak]), [[11, 'fixed', 7]]);
    });

    test(`[${eng.name}] a large batch is split under the parameter limit`, { skip }, async () => {
        const ctx = await fresh(eng);
        const many = Array.from({ length: 12000 }, (_, i) => ({ project_id: 2, metric: `m${i}`, value: i, peak: i, first_seen: i }));
        await ctx.UpUsage.upsert(many, { on: ['project_id', 'metric'] });
        await ctx.UpUsage.upsert(many, { on: ['project_id', 'metric'], update: { value: 'increment' } });
        assert.equal(await ctx.UpUsage.where('u => u.project_id == $$', 2).count(), 12000);
        assert.equal(await ctx.UpUsage.where('u => u.project_id == $$', 2).sum('value'), 2 * (11999 * 12000) / 2);
    });

    test(`[${eng.name}] executeUpdate takes increment, decrement, max, min and ifNull`, { skip }, async () => {
        const ctx = await fresh(eng);
        await ctx.UpUsage.upsert([
            { project_id: 3, metric: 'x', value: 10, peak: null, first_seen: 50, note: null },
            { project_id: 3, metric: 'y', value: 20, peak: 8, first_seen: 70, note: 'y' },
        ], { on: ['project_id', 'metric'] });
        const n = await ctx.UpUsage.where('u => u.project_id == $$', 3)
            .executeUpdate({ value: { increment: 5 }, peak: { max: 6 }, first_seen: { min: 60 }, note: { ifNull: 'filled' } });
        assert.equal(n, 2);
        await ctx.UpUsage.where('u => u.metric == $$', 'y').executeUpdate({ value: { decrement: 1 } });
        assert.deepEqual((await rows(ctx)).map((r) => [r.metric, r.value, r.peak, r.first_seen, r.note]),
            [['x', 15, 6, 50, 'filled'], ['y', 24, 8, 60, 'y']]);
    });

    test(`[${eng.name}] mistakes are named`, { skip }, async () => {
        const ctx = await fresh(eng);
        await assert.rejects(() => ctx.UpUsage.upsert({ project_id: 1, metric: 'a', value: 1 }), /needs \{ on:/);
        await assert.rejects(() => ctx.UpUsage.upsert({ project_id: 1, metric: 'a', value: 1, nope: 2 }, { on: ['project_id', 'metric'] }), /'nope' is not a column/);
        await assert.rejects(() => ctx.UpUsage.upsert([{ project_id: 1, metric: 'a', value: 1 }, { project_id: 1, metric: 'b' }], { on: ['project_id', 'metric'] }), /same fields/);
        await assert.rejects(() => ctx.UpUsage.upsert({ project_id: 1, metric: 'a', value: 1 }, { on: ['project_id', 'metric'], update: { metric: 'set' } }), /in on:/);
        await assert.rejects(() => ctx.UpUsage.upsert({ project_id: 1, metric: 'a', value: 1, note: 'n' }, { on: ['project_id', 'metric'], update: { note: 'increment' } }), /needs a number column/);
        await assert.rejects(() => ctx.UpUsage.upsert({ project_id: 1, metric: 'a', value: 1 }, { on: ['project_id', 'metric'], update: { value: 'bump' } }), /must be one of/);
        await assert.rejects(() => ctx.UpUsage.where('u => u.id == $$', 1).upsert({ project_id: 1, metric: 'a', value: 1 }, { on: ['project_id', 'metric'] }), /not after where/);
    });
}

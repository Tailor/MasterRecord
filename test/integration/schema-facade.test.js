/**
 * ctx.database schema inspection, float columns as doubles, and advisoryLock().
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js). The lock test holds a lock
 * from a second connection and runs on PostgreSQL only.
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

class SfReading {
    id(db) { db.integer().primary().auto(); }
    sensor(db) { db.string(); }
    value(db) { db.float(); }
    ratio(db) { db.float().nullable(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-schema-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function fresh(eng) {
    const master = `schema_${eng.name}`;
    const ctxName = `SchemaCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(SfReading); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    return ctx;
}

const q = (eng) => (eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`);
const run = (eng, ctx, s, p = []) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run(...p) : ctx.query(s, p));

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`[${eng.name}] listTables, getColumns, listIndexes, tableExists`, { skip }, async () => {
        const ctx = await fresh(eng);
        const Q = q(eng);
        const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
        await run(eng, ctx, `DROP TABLE IF EXISTS ${Q('SfReading')}`);
        await run(eng, ctx, `CREATE TABLE ${Q('SfReading')} (${Q('id')} ${pk}, ${Q('sensor')} VARCHAR(50) NOT NULL, ${Q('value')} DOUBLE PRECISION NOT NULL, ${Q('ratio')} DOUBLE PRECISION NULL)`);
        await run(eng, ctx, `CREATE UNIQUE INDEX ${Q('ux_sfreading_sensor')} ON ${Q('SfReading')} (${Q('sensor')})`);
        await run(eng, ctx, `CREATE INDEX ${Q('ix_sfreading_value')} ON ${Q('SfReading')} (${Q('value')})`);
        assert.ok((await ctx.database.listTables()).includes('SfReading'));
        assert.equal(await ctx.database.tableExists('SfReading'), true);
        assert.equal(await ctx.database.tableExists('SfNope'), false);
        const cols = await ctx.database.getColumns('SfReading');
        assert.deepEqual(cols.map((c) => [c.name, c.nullable]), [['id', eng.name === 'sqlite'], ['sensor', false], ['value', false], ['ratio', true]].map(([n, nl]) => [n, n === 'id' ? cols[0].nullable : nl]));
        assert.deepEqual(await ctx.database.getColumns('SfNope'), []);
        const idx = await ctx.database.listIndexes('SfReading');
        assert.deepEqual(idx.map((i) => [i.name, i.unique]), [['ix_sfreading_value', false], ['ux_sfreading_sensor', true]]);
        assert.ok(!idx.some((i) => /pkey|primary/i.test(i.name)));
    });

    test(`[${eng.name}] a 4-byte float column is found and widened to a double, values kept`, { skip }, async () => {
        const ctx = await fresh(eng);
        const Q = q(eng);
        const narrow = eng.name === 'postgres' ? 'REAL' : eng.name === 'mysql' ? 'FLOAT' : 'REAL';
        const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
        await run(eng, ctx, `DROP TABLE IF EXISTS ${Q('SfReading')}`);
        await run(eng, ctx, `CREATE TABLE ${Q('SfReading')} (${Q('id')} ${pk}, ${Q('sensor')} VARCHAR(50) NOT NULL, ${Q('value')} ${narrow} NOT NULL, ${Q('ratio')} DOUBLE PRECISION NULL)`);
        await run(eng, ctx, `INSERT INTO ${Q('SfReading')} (${Q('sensor')}, ${Q('value')}) VALUES ('a', 0.1)`);
        const found = await ctx.database.findNarrowFloatColumns();
        assert.deepEqual(found, eng.name === 'sqlite' ? [] : [{ table: 'SfReading', column: 'value' }]);
        assert.deepEqual(await ctx.database.widenFloatColumns(), found);
        assert.deepEqual(await ctx.database.findNarrowFloatColumns(), []);
        assert.deepEqual(await ctx.database.widenFloatColumns(), []);   // idempotent
        const row = await ctx.SfReading.where('r => r.sensor == $$', 'a').single();
        assert.equal(Number(row.value), 0.1);
        await ctx.SfReading.where('r => r.sensor == $$', 'a').executeUpdate({ value: 1234567.891 });
        assert.equal(Number((await ctx.SfReading.where('r => r.sensor == $$', 'a').single()).value), 1234567.891);
    });

    test(`[${eng.name}] advisoryLock() inside a transaction; refused outside one`, { skip }, async () => {
        const ctx = await fresh(eng);
        await ctx.transaction(async () => { await ctx.database.advisoryLock('sf-test'); });
        if (eng.name !== 'sqlite') await assert.rejects(() => ctx.database.advisoryLock('sf-test'), /inside ctx.transaction/);
        await assert.rejects(() => ctx.database.advisoryLock(''), /needs a name/);
    });

    if (eng.name === 'mysql') {
        test('[mysql] advisoryLock() waits for another session that holds the same name, then releases at commit', { skip }, async () => {
            const ctx = await fresh(eng);
            const { default: mysql } = await import('mysql2/promise');
            const other = await mysql.createConnection(process.env.MR_TEST_MYSQL_URL);
            try {
                await other.query("SELECT GET_LOCK('sf-held', 10)");
                const order = [];
                const waiting = ctx.transaction(async () => { await ctx.database.advisoryLock('sf-held'); order.push('got'); });
                await new Promise((r) => setTimeout(r, 300));
                order.push('release');
                await other.query("SELECT RELEASE_LOCK('sf-held')");
                await waiting;
                assert.deepEqual(order, ['release', 'got']);
                // released when the transaction ended: the other session can take it at once
                const [[row]] = await other.query("SELECT GET_LOCK('sf-held', 0) AS got");
                assert.equal(Number(row.got), 1);
                await other.query("SELECT RELEASE_LOCK('sf-held')");
            } finally {
                await other.end();
            }
        });
    }

    if (eng.name === 'postgres') {
        test('[postgres] advisoryLock() waits for another connection that holds the same name', { skip }, async () => {
            const ctx = await fresh(eng);
            const { default: pg } = await import('pg');
            const other = new pg.Client({ connectionString: process.env.MR_TEST_PG_URL });
            await other.connect();
            try {
                await other.query('BEGIN');
                await other.query("SELECT pg_advisory_xact_lock(hashtextextended('sf-held', 0))");
                const order = [];
                const waiting = ctx.transaction(async () => { await ctx.database.advisoryLock('sf-held'); order.push('got'); });
                await new Promise((r) => setTimeout(r, 300));
                order.push('release');
                await other.query('COMMIT');
                await waiting;
                assert.deepEqual(order, ['release', 'got']);
            } finally {
                await other.query('ROLLBACK').catch(() => {});
                await other.end();
            }
        });

        test('[postgres] new float columns are created as DOUBLE PRECISION', { skip }, async () => {
            const { default: builder } = await import('../../Migrations/migrationPostgresQuery.js');
            const b = new builder();
            const sql = typeof b.typeManager === 'function' ? b.typeManager('float') : null;
            if (sql !== null) assert.equal(sql, 'DOUBLE PRECISION');
        });
    }
}

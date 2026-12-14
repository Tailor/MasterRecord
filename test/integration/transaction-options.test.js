/**
 * ctx.transaction(fn, { isolation, lock }) and beginTransaction(options)
 * (1.42.0). Before, the second argument was ignored.
 *
 *   isolation  PostgreSQL BEGIN ISOLATION LEVEL; MySQL SET TRANSACTION
 *              ISOLATION LEVEL on the transaction's connection; SQLite
 *              accepts it (always serializable).
 *   lock       SQLite BEGIN DEFERRED | IMMEDIATE | EXCLUSIVE; refused on
 *              PostgreSQL and MySQL.
 *
 * The isolation tests prove behaviour, not a setting: a second connection
 * commits a row while the transaction is open, and only READ COMMITTED sees it
 * on the second read. SQLite always runs; MySQL and PostgreSQL run when
 * MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import pg from 'pg';
import mysql from 'mysql2/promise';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());
process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';

class TxoItem {
    id(db) { db.integer().primary().auto(); }
    label(db) { db.string(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-txopts-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function fresh(target) {
    const Cls = class extends context { constructor() { super(); this.env(target); this.dbset(TxoItem); } };
    const ctx = new Cls();
    await ctx._ensureReady();
    return ctx;
}

// A second, independent connection (not masterrecord's pool) that writes while the transaction is open.
async function otherWriter(eng) {
    const t = eng.target;
    if (eng.name === 'postgres') {
        const c = new pg.Client({ host: t.host, port: t.port, user: t.user, password: t.password, database: t.database });
        await c.connect();
        return { insert: (label) => c.query('INSERT INTO "TxoItem" ("label") VALUES ($1)', [label]), end: () => c.end() };
    }
    const c = await mysql.createConnection({ host: t.host, port: t.port, user: t.user, password: t.password, database: t.database });
    await c.query('SET SESSION innodb_lock_wait_timeout = 1');
    return { insert: (label) => c.execute('INSERT INTO `TxoItem` (`label`) VALUES (?)', [label]), end: () => c.end() };
}

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';

    test(`${eng.name}: isolation is honoured — repeatable read keeps one snapshot, read committed sees a commit`, { skip }, async () => {
        const ctx = await fresh(eng.target);
        await ctx.query(`DROP TABLE IF EXISTS ${q('TxoItem')}`);
        await ctx.query(`CREATE TABLE ${q('TxoItem')} (${q('id')} ${pk}, ${q('label')} VARCHAR(50))`);
        const other = await otherWriter(eng);
        try {
            await ctx.TxoItem.insert({ label: 'first' });
            const seen = async (isolation) => ctx.transaction(async () => {
                const before = await ctx.TxoItem.count();
                await other.insert(`during ${isolation}`);
                const afterCount = await ctx.TxoItem.count();
                return afterCount - before;
            }, { isolation });
            assert.equal(await seen('repeatable read'), 0, 'repeatable read: the second read sees the same rows');
            assert.equal(await seen('read committed'), 1, 'read committed: the committed row appears');
            if (eng.name === 'postgres') {
                assert.equal(await seen('serializable'), 0, 'serializable: the second read sees the same rows');
            } else {
                // InnoDB SERIALIZABLE turns the reads into locking reads: the other
                // connection's insert waits for this transaction (and times out here).
                await assert.rejects(seen('serializable'), (e) => e.code === 'ER_LOCK_WAIT_TIMEOUT');
            }
            // The level is for that transaction only: the default comes back.
            const level = await ctx.transaction(async () => eng.name === 'postgres'
                ? (await ctx.query('SHOW transaction_isolation'))[0].transaction_isolation
                : 'n/a');
            if (eng.name === 'postgres') assert.equal(level, 'read committed');
            // beginTransaction takes the same options; spelling is forgiving, values are not.
            await ctx.beginTransaction({ isolation: 'REPEATABLE_READ' });
            await ctx.rollback();
            await assert.rejects(ctx.transaction(async () => 1, { isolation: 'read uncommitted' }), /unknown transaction isolation/);
            await assert.rejects(ctx.transaction(async () => 1, { isolation: 'snapshot' }), /unknown transaction isolation/);
            await assert.rejects(ctx.transaction(async () => 1, { lock: 'immediate' }), /SQLite only/);
            await assert.rejects(ctx.transaction(async () => 1, { timeout: 5 }), /unknown transaction option 'timeout'/);
            await assert.rejects(ctx.transaction(async () => 1, 'serializable'), /must be an object/);
            assert.equal(ctx.inTransaction, false, 'a refused option opens nothing');
            assert.equal(await ctx.transaction(async () => 'ok'), 'ok', 'the context still works');
        } finally {
            await other.end();
            await ctx.query(`DROP TABLE IF EXISTS ${q('TxoItem')}`);
            await ctx.close();
        }
    });
}

test('sqlite: lock immediate takes the write lock at begin; deferred does not', async () => {
    const file = path.join(root, 'lock.sqlite');
    const ctx = await fresh({ type: 'better-sqlite3', connection: file });
    await ctx.query('CREATE TABLE IF NOT EXISTS "TxoItem" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "label" TEXT)');
    const other = new Database(file, { timeout: 0 });
    try {
        // Deferred (the default): nothing is locked until the first write.
        await ctx.transaction(async () => {
            other.prepare('BEGIN IMMEDIATE').run();
            other.prepare('ROLLBACK').run();
        });
        // Immediate: another writer cannot begin while the transaction is open.
        await ctx.transaction(async () => {
            assert.throws(() => other.prepare('BEGIN IMMEDIATE').run(), (e) => e.code === 'SQLITE_BUSY');
            await ctx.TxoItem.insert({ label: 'in' });
        }, { lock: 'immediate' });
        assert.equal(other.prepare('SELECT COUNT(*) AS n FROM "TxoItem"').get().n, 1);
        // Exclusive: readers are kept out too (rollback-journal mode).
        await ctx.transaction(async () => {
            assert.throws(() => other.prepare('SELECT COUNT(*) AS n FROM "TxoItem"').get(), (e) => e.code === 'SQLITE_BUSY');
        }, { lock: 'exclusive' });
        // A rollback inside an immediate transaction undoes the write.
        await assert.rejects(ctx.transaction(async () => { await ctx.TxoItem.insert({ label: 'gone' }); throw new Error('stop'); }, { lock: 'immediate' }), /stop/);
        assert.equal(await ctx.TxoItem.count(), 1);
        // Isolation words are accepted (SQLite is serializable); unknown values are not.
        for (const isolation of ['read committed', 'repeatable read', 'serializable']) {
            assert.equal(await ctx.transaction(async () => isolation, { isolation, lock: 'immediate' }), isolation);
        }
        await assert.rejects(ctx.transaction(async () => 1, { lock: 'later' }), /unknown transaction lock/);
        await assert.rejects(ctx.transaction(async () => 1, { isolation: 'chaos' }), /unknown transaction isolation/);
    } finally {
        other.close();
        await ctx.close();
    }
});

/**
 * Binary values (1.42.0) on every engine:
 *   - insert() and add()+saveChanges() write a Buffer or Uint8Array to a
 *     binary() column (they threw "contains an Object, expected a scalar
 *     value"; when that check was passed, the engines dropped the value and
 *     wrote NULL);
 *   - a Buffer or Uint8Array is a $$ parameter in where(), so a
 *     compare-and-set executeUpdate on bytes works;
 *   - reads give back a Buffer;
 *   - byteSlice(field, { start, length }) reads a value's size and a slice of
 *     it without reading the whole value.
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
process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';

class BvFile {
    path(db) { db.string().primary(); }
    bytes(db) { db.binary(); }
    note(db) { db.string().nullable(); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-binary-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'binary.sqlite') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

const ALL_BYTES = Buffer.from(Array.from({ length: 256 }, (_, i) => i));   // every byte value, NUL included

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const blob = eng.name === 'sqlite' ? 'BLOB' : eng.name === 'mysql' ? 'LONGBLOB' : 'BYTEA';

    test(`${eng.name}: bytes in through insert/add, out as Buffer, compared in where, sliced with byteSlice`, { skip }, async () => {
        const Cls = class extends context { constructor() { super(); this.env(eng.target); this.dbset(BvFile); } };
        const ctx = new Cls();
        await ctx._ensureReady();
        await ctx.query(`DROP TABLE IF EXISTS ${q('BvFile')}`);
        await ctx.query(`CREATE TABLE ${q('BvFile')} (${q('path')} VARCHAR(100) PRIMARY KEY, ${q('bytes')} ${blob} NOT NULL, ${q('note')} VARCHAR(50))`);
        try {
            // insert(): Buffer and Uint8Array (a view into a larger buffer: only its bytes go).
            await ctx.BvFile.insert({ path: 'a.bin', bytes: ALL_BYTES });
            const backing = new Uint8Array([9, 9, 1, 2, 0, 3, 9]);
            await ctx.BvFile.insert({ path: 'u.bin', bytes: backing.subarray(2, 6) });
            // add() + saveChanges(), several rows in one batch.
            ctx.BvFile.add({ path: 'b.txt', bytes: Buffer.from('hello world') });
            ctx.BvFile.add({ path: 'e.bin', bytes: Buffer.alloc(0) });
            await ctx.saveChanges();

            const rows = await ctx.BvFile.orderBy('f => f.path').asNoTracking().toList();
            assert.deepEqual(rows.map(r => r.path), ['a.bin', 'b.txt', 'e.bin', 'u.bin']);
            for (const r of rows) assert.ok(Buffer.isBuffer(r.bytes), `${r.path} reads back as a Buffer`);
            assert.ok(rows[0].bytes.equals(ALL_BYTES));
            assert.equal(rows[1].bytes.toString('utf8'), 'hello world');
            assert.equal(rows[2].bytes.length, 0);
            assert.deepEqual([...rows[3].bytes], [1, 2, 0, 3]);
            const tracked = await ctx.BvFile.where('f => f.path == $$', 'a.bin').single();
            assert.ok(Buffer.isBuffer(tracked.bytes) && tracked.bytes.equals(ALL_BYTES), 'a tracked read is a Buffer too');
            ctx.clearChangeTracker();

            // where() with bytes: equality on the value, Buffer or Uint8Array.
            assert.deepEqual((await ctx.BvFile.where('f => f.bytes == $$', Buffer.from('hello world')).asNoTracking().toList()).map(r => r.path), ['b.txt']);
            assert.deepEqual((await ctx.BvFile.where('f => f.bytes == $$', new Uint8Array([1, 2, 0, 3])).asNoTracking().toList()).map(r => r.path), ['u.bin']);

            // Compare-and-set: the update lands only when the stored bytes are still the expected ones.
            const cas = (expected, next) => ctx.BvFile.where('f => f.path == $$ && f.bytes == $$', 'b.txt', expected).executeUpdate({ bytes: next });
            assert.equal(await cas(Buffer.from('hello world'), Buffer.from('second')), 1);
            assert.equal(await cas(Buffer.from('hello world'), Buffer.from('stale')), 0, 'a stale compare changes nothing');
            assert.equal((await ctx.BvFile.where('f => f.path == $$', 'b.txt').asNoTracking().single()).bytes.toString(), 'second');

            // A tracked update of a bytes column.
            const t = await ctx.BvFile.where('f => f.path == $$', 'u.bin').single();
            t.bytes = new Uint8Array([7, 7]);
            await ctx.saveChanges();
            assert.deepEqual([...(await ctx.BvFile.where('f => f.path == $$', 'u.bin').asNoTracking().single()).bytes], [7, 7]);

            // byteSlice: the size and the first bytes without reading the rest.
            const head = await ctx.BvFile.where('f => f.path == $$', 'a.bin').byteSlice('bytes', { length: 16 });
            assert.equal(head.size, 256);
            assert.ok(Buffer.isBuffer(head.bytes) && head.bytes.equals(ALL_BYTES.subarray(0, 16)));
            const mid = await ctx.BvFile.where('f => f.path == $$', 'a.bin').byteSlice('bytes', { start: 250, length: 100 });
            assert.deepEqual([...mid.bytes], [250, 251, 252, 253, 254, 255]);
            const empty = await ctx.BvFile.where('f => f.path == $$', 'e.bin').byteSlice('bytes', { length: 10 });
            assert.equal(empty.size, 0);
            assert.equal(empty.bytes.length, 0);
            assert.equal(await ctx.BvFile.where('f => f.path == $$', 'nope').byteSlice('bytes', { length: 1 }), null);
            const first = await ctx.BvFile.orderByDescending('f => f.path').byteSlice('bytes', { length: 3 });
            assert.deepEqual([...first.bytes], [7, 7], 'orderBy picks the row');
            await assert.rejects(ctx.BvFile.byteSlice('bytes', { length: 0 }), /positive integer/);
            await assert.rejects(ctx.BvFile.byteSlice('bytes', { start: -1, length: 1 }), /non-negative/);
            await assert.rejects(ctx.BvFile.byteSlice('nope', { length: 1 }), /not a column/);

            // A plain object is still refused for a binary column, and bytes are refused for a text column.
            await assert.rejects(ctx.BvFile.insert({ path: 'o.bin', bytes: { not: 'bytes' } }), /contains an Object/);
            await assert.rejects(ctx.BvFile.insert({ path: 'n.bin', bytes: Buffer.from('x'), note: Buffer.from('y') }), /contains an Object/);
        } finally {
            await ctx.query(`DROP TABLE IF EXISTS ${q('BvFile')}`);
            await ctx.close();
        }
    });
}

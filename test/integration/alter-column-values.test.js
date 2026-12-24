/**
 * What alterColumn() makes of the values, of a default and of a key.
 *
 * Until 1.61.0
 *   - PostgreSQL refused a number or a boolean that becomes a json(), and the other way round, a json() that
 *     becomes unique, and a default that has no form in the new type;
 *   - MySQL refused each change of a primary key ("Multiple primary key defined"), and each change between a
 *     computed value that is not stored and any other column;
 *   - on MySQL a type given alone made the column required and took its default away;
 *   - a key that begins to number its rows did not do so on PostgreSQL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

const BOTH = ['sqlite', 'mysql', 'postgres'];
/** [the column before, a value, the column after, that value now, the engines] */
const VALUES = [
    [{ type: 'integer' }, 5, { type: 'json' }, 5],
    [{ type: 'boolean' }, true, { type: 'json' }, true, ['postgres']],
    [{ type: 'decimal' }, '1.5', { type: 'json' }, 1.5, ['postgres']],
    [{ type: 'json' }, '5', { type: 'integer' }, 5],
    [{ type: 'json' }, '"a"', { type: 'string' }, 'a', ['postgres']],
    [{ type: 'boolean' }, true, { type: 'integer' }, 1],
    [{ type: 'integer' }, 1, { type: 'boolean' }, true],
    [{ type: 'string' }, '12', { type: 'integer' }, 12],
    [{ type: 'integer' }, null, { type: 'uuid' }, null],
    [{ type: 'uuid' }, null, { type: 'integer' }, null],
    [{ type: 'integer', computedSql: 'n * 2', computedStored: false }, undefined, { type: 'integer' }, 10],
    [{ type: 'integer', computedSql: 'n * 2', computedStored: false }, undefined, { type: 'json' }, 10],
    [{ type: 'integer' }, 1, { type: 'integer', computedSql: 'n * 3', computedStored: false }, 15],
    [{ type: 'integer', computedSql: 'n * 2' }, undefined, { type: 'integer', computedSql: 'n * 3', computedStored: false }, 15],
];
const says = ({ type, computedSql, computedStored }) => `${type}${computedSql ? ` (${computedSql}${computedStored === false ? ', not stored' : ''})` : ''}`;
const plain = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return v; } };

class AvItem { id(db) { db.integer().primary().auto(); } n(db) { db.integer().nullable(); } }

for (const eng of engines('alter-column-values')) {
    const q = eng.quote, T = q('AvItem');
    const field = (name, more) => ({ tableName: 'AvItem', name, nullable: true, ...more });

    test(`[${eng.name}] a column of another type has its values`, eng.opts, async () => {
        const { db, migration } = await eng.open([AvItem]);
        await db.execute(`INSERT INTO ${T} (n) VALUES (5)`);
        for (const [before, value, after, now, only = BOTH] of VALUES) {
            if (!only.includes(eng.name)) continue;
            await migration.addColumn(field('v', before));
            if (value !== undefined && value !== null) await db.execute(`UPDATE ${T} SET v = ${typeof value === 'string' ? `'${value}'` : value === true && eng.name === 'sqlite' ? 1 : value}`);
            await migration.alterColumn(field('v', after));
            const [row] = await db.query(`SELECT v FROM ${T}`);
            const same = typeof now === 'boolean' ? Boolean(plain(row.v)) : plain(row.v);
            assert.deepEqual(same, now, `${says(before)} -> ${says(after)}`);
            await migration.dropColumn(field('v', after));
        }
    });

    test(`[${eng.name}] a type given alone leaves the rest of the column as it is`, eng.opts, async () => {
        class AvPart { id(db) { db.integer().primary().auto(); } name(db) { db.string(20).nullable(); } size(db) { db.integer().default(3); } must(db) { db.string(20).notNullable(); } note(db) { db.string(20).nullable().default('a'); } }
        const { db, migration } = await eng.open([AvPart]);
        for (const [name, type] of [['name', 'text'], ['size', 'bigint'], ['note', 'string'], ['must', 'string']]) await migration.alterColumn({ tableName: 'AvPart', name, type, ...(type === 'string' ? { typeSize: 60 } : {}) });
        await migration.alterColumn({ tableName: 'AvPart', name: 'id', type: 'bigint' });
        for (let i = 0; i < 2; i++) await db.execute(`INSERT INTO ${q('AvPart')} (name, must) VALUES (NULL, 'm')`);
        assert.deepEqual((await db.query(`SELECT * FROM ${q('AvPart')} ORDER BY id`)).map(r => [Number(r.id), r.name, Number(r.size), r.note]), [[1, null, 3, 'a'], [2, null, 3, 'a']]);
        await assert.rejects(db.execute(`INSERT INTO ${q('AvPart')} (must) VALUES (NULL)`), /null/i);
    });

    test(`[${eng.name}] a json column becomes unique`, { ...eng.opts, skip: eng.name === 'mysql' ? 'MySQL has no index over a JSON' : eng.opts.skip }, async () => {
        const { db, migration } = await eng.open([AvItem]);
        await migration.addColumn(field('v', { type: 'string' }));
        await db.execute(`INSERT INTO ${T} (v) VALUES ('{"a":1}'), ('{"a":1}')`);
        await assert.rejects(migration.alterColumn(field('v', { type: 'string', unique: true })), /1 value of it is in more than one row/);
        await db.execute(`UPDATE ${T} SET v = '{"a":2}' WHERE id = 2`);
        await migration.alterColumn(field('v', { type: 'string', unique: true }));
        await assert.rejects(db.execute(`UPDATE ${T} SET v = '{"a":2}'`), /unique|duplicate/i);
    });

    test(`[${eng.name}] a default without a form in the new type stops the change, and nothing is lost`, { ...eng.opts, skip: eng.name !== 'postgres' ? 'PostgreSQL alone looks at it' : eng.opts.skip }, async () => {
        const { db, migration } = await eng.open([AvItem]);
        await migration.addColumn(field('v', { type: 'string', default: 'x' }));
        await assert.rejects(migration.alterColumn({ tableName: 'AvItem', name: 'v', type: 'integer' }), /invalid input syntax for type integer/);
        await db.execute(`INSERT INTO ${T} (n) VALUES (1)`);
        assert.equal((await db.query(`SELECT v FROM ${T}`))[0].v, 'x');
        // With another one it goes.
        await db.execute(`UPDATE ${T} SET v = '4'`);
        await migration.alterColumn(field('v', { type: 'integer', default: 7 }));
        await db.execute(`INSERT INTO ${T} (n) VALUES (2)`);
        assert.deepEqual((await db.query(`SELECT v FROM ${T} ORDER BY id`)).map(r => r.v), [4, 7]);
    });

    test(`[${eng.name}] a key begins to number its rows, and stops`, eng.opts, async () => {
        class AvKey { id(db) { db.integer().primary(); } name(db) { db.string(20).nullable(); } }
        const { db, migration } = await eng.open([AvKey]);
        const K = q('AvKey');
        const key = (auto) => migration.alterColumn({ tableName: 'AvKey', name: 'id', type: 'integer', primary: true, nullable: false, auto });
        await db.execute(`INSERT INTO ${K} (id, name) VALUES (7, 'a')`);
        for (let i = 0; i < 2; i++) await key(true);
        await db.execute(`INSERT INTO ${K} (name) VALUES ('b')`);
        assert.deepEqual((await db.query(`SELECT id FROM ${K} ORDER BY id`)).map(r => Number(r.id)), [7, 8]);
        await key(false);
        await db.execute(`INSERT INTO ${K} (id, name) VALUES (20, 'c')`);
        if (eng.name !== 'sqlite') await assert.rejects(db.execute(`INSERT INTO ${K} (name) VALUES ('d')`));
        assert.equal((await db.query(`SELECT id FROM ${K}`)).length, 3);
    });
}

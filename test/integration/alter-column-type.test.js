/**
 * alterColumn() to a type that PostgreSQL does not derive from text itself.
 * Until 1.54.1 it failed there: 'column "data" cannot be cast automatically to
 * type jsonb'. The rows keep their values on every engine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class AcRow {
    id(db) { db.integer().primary().auto(); }
    data(db) { db.json().nullable(); }
    amount(db) { db.integer().nullable(); }
    word(db) { db.string(5).nullable(); }
}

for (const eng of engines('alter-column-type')) {
    test(`[${eng.name}] a column of text becomes json and integer, and the rows stay`, eng.opts, async () => {
        const { db, migration } = await eng.open([AcRow]);
        const q = eng.quote;
        await db.execute(`DROP TABLE ${q('AcRow')}`);
        const id = { sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT', mysql: 'INTEGER AUTO_INCREMENT PRIMARY KEY', postgres: 'SERIAL PRIMARY KEY' }[eng.name];
        await db.execute(`CREATE TABLE ${q('AcRow')} (${q('id')} ${id}, ${q('data')} TEXT, ${q('amount')} TEXT, ${q('word')} TEXT)`);
        await db.execute(`INSERT INTO ${q('AcRow')} (${q('data')}, ${q('amount')}, ${q('word')}) VALUES ('{"a":1}', '12', 'short'), (NULL, NULL, 'far too long')`);

        await migration.alterColumn({ tableName: 'AcRow', name: 'data', type: 'json', nullable: true });
        await migration.alterColumn({ tableName: 'AcRow', name: 'amount', type: 'integer', nullable: true });
        const parsed = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
        const rows = await db.AcRow.orderBy(r => r.id).toList();
        assert.deepEqual(rows.map(r => [parsed(r.data), r.amount]), [[{ a: 1 }, 12], [null, null]]);

        // Nothing is cut: a text that is too long for the new column stops the change (SQLite has no lengths).
        const shorter = migration.alterColumn({ tableName: 'AcRow', name: 'word', type: 'string', typeSize: 5, nullable: true });
        if (eng.name === 'sqlite') await shorter;
        else await assert.rejects(shorter, /too long/i);
        assert.deepEqual((await db.AcRow.orderBy(r => r.id).toList()).map(r => r.word), ['short', 'far too long']);
    });
}

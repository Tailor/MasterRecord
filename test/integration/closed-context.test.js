/**
 * A context that is closed says so. Until 1.54.1 a read or a save on it failed
 * with "Cannot read properties of null (reading 'startTransaction')".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class ClRow { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }

for (const eng of engines('closed-context')) {
    test(`[${eng.name}] work on a closed context names the reason`, eng.opts, async () => {
        const { db, Context } = await eng.open([ClRow]);
        const old = new Context();
        const row = old.ClRow.new();
        row.name = 'first';
        await old.saveChanges();
        await old.close();

        assert.equal(await old.saveChanges(), true, 'nothing to write is no error');
        const closed = { name: 'DatabaseConnectionError', message: /This context is closed/ };
        await assert.rejects(() => old.ClRow.toList(), closed);
        await assert.rejects(() => old.ClRow.where(r => r.id == $$, 1).single(), closed);
        await assert.rejects(() => old.query('SELECT 1'), closed);
        await assert.rejects(() => old.transaction(async () => 1), closed);
        row.name = 'second';
        await assert.rejects(() => old.saveChanges(), closed);
        await old.close();

        assert.deepEqual((await db.ClRow.toList()).map(r => r.name), ['first'], 'the others go on');
    });

    test(`[${eng.name}] a closed context that is given its settings again works`, eng.opts, async () => {
        const { db, config } = await eng.open([ClRow]);
        await db.close();
        await db.env(config);
        db.ClRow.new().name = 'again';
        await db.saveChanges();
        assert.equal(await db.ClRow.count(), 1);
    });
}

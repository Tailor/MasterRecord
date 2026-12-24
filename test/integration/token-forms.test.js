/**
 * concurrencyToken(): a token that was given as a Date, a number, or through a transformer is compared with the
 * form the column holds, so the second save of the same entity is no clash. A row somebody else changed still is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

const AS_JSON = { toDatabase: (v) => (v == null ? v : JSON.stringify(v)), fromDatabase: (v) => (v == null ? v : JSON.parse(v)) };
const DAY = new Date('2026-07-01T08:00:00Z');

class TfDated { id(db) { db.integer().primary().auto(); } title(db) { db.string(); } token(db) { db.datetime().concurrencyToken(); } }
class TfTexted { id(db) { db.integer().primary().auto(); } title(db) { db.string(); } token(db) { db.text().concurrencyToken(); } }
class TfListed { id(db) { db.integer().primary().auto(); } title(db) { db.string(); } token(db) { db.text().transform(AS_JSON).concurrencyToken(); } }

for (const eng of engines('token-forms')) {
    for (const [what, set, first, second] of [
        ['a Date', 'TfDated', DAY, new Date(+DAY + 5000)],
        ['a number in a column of text', 'TfTexted', 5, 6],
        ['a list behind a transformer', 'TfListed', ['a'], ['b', 'c']],
    ]) {
        test(`[${eng.name}] a token given as ${what} is no clash with itself`, eng.opts, async () => {
            const { db, Context } = await eng.open([TfDated, TfTexted, TfListed]);
            const row = db[set].new();
            row.title = 'one'; row.token = first;
            await db.saveChanges();
            row.title = 'two';
            await db.saveChanges();
            row.token = second;
            await db.saveChanges();
            row.title = 'three';
            await db.saveChanges();

            const other = new Context();
            const same = await other[set].findById(row.id);
            assert.equal(same.title, 'three');
            same.token = first; same.title = 'theirs';
            await other.saveChanges();

            row.title = 'mine';
            await assert.rejects(db.saveChanges(), { name: 'ConcurrencyError' });
            assert.equal((await new Context()[set].findById(row.id)).title, 'theirs');

            const last = new Context();
            last.remove(await last[set].findById(row.id));
            await last.saveChanges();
            assert.equal(await last[set].count(), 0);
        });
    }
}

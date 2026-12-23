/**
 * A row read with asNoTracking() is written when somebody asks for it: save(),
 * delete(), attach() and remove() on the row do what they say. An edit alone
 * is still nobody's.
 *
 * Until 1.54.1 all four answered as if they had worked, and wrote nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class UsRow {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    note(db) { db.string().nullable(); }
}

for (const eng of engines('untracked-save')) {
    test(`[${eng.name}] save(), attach(), delete() and remove() write a row that was read without tracking`, eng.opts, async () => {
        const { db, Context } = await eng.open([UsRow]);
        const rows = await db.UsRow.insert(['saved', 'attached', 'changes', 'elsewhere', 'deleted', 'removed', 'range'].map(name => ({ name, note: 'old' })));
        const read = (i) => db.UsRow.asNoTracking().findById(rows[i].id);
        const now = async (i) => { const row = await read(i); return row && [row.name, row.note]; };

        const saved = await read(0);
        saved.name = 'saved 2';
        // Somebody else's edit of another column stays: only what changed here is written.
        await db.UsRow.where('r => r.id == $$', saved.id).executeUpdate({ note: 'theirs' });
        assert.equal(await saved.save(), true);
        assert.deepEqual(await now(0), ['saved 2', 'theirs'], 'save()');
        saved.note = 'again';
        await saved.save();
        assert.deepEqual(await now(0), ['saved 2', 'again'], 'save() once more');

        const attached = await read(1);
        attached.name = 'attached 2';
        db.attach(attached);
        await db.saveChanges();
        assert.deepEqual(await now(1), ['attached 2', 'old'], 'attach(row)');

        db.attach(await read(2), { name: 'changes 2' });
        await db.saveChanges();
        assert.deepEqual(await now(2), ['changes 2', 'old'], 'attach(row, changes)');

        const elsewhere = await new Context().UsRow.asNoTracking().findById(rows[3].id);
        elsewhere.name = 'elsewhere 2';
        db.attach(elsewhere);
        await db.saveChanges();
        assert.deepEqual(await now(3), ['elsewhere 2', 'old'], 'attach() a row of another context');

        await (await read(4)).delete();
        assert.equal(await now(4), null, 'delete()');
        db.UsRow.remove(await read(5));
        await db.saveChanges();
        assert.equal(await now(5), null, 'remove()');
        db.UsRow.removeRange([await read(6)]);
        await db.saveChanges();
        assert.equal(await now(6), null, 'removeRange()');
    });

    test(`[${eng.name}] an edit alone of such a row is not saved, and the context keeps nothing`, eng.opts, async () => {
        const { db } = await eng.open([UsRow]);
        const { id } = await db.UsRow.insert({ name: 'as it was' });
        const row = await db.UsRow.asNoTracking().findById(id);
        row.name = 'edited';
        assert.equal(db.hasChanges(), false);
        await db.saveChanges();
        assert.equal((await db.UsRow.asNoTracking().findById(id)).name, 'as it was');
        assert.equal(db.__trackedEntities.length, 0);
    });
}

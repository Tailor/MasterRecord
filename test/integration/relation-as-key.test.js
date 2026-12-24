/**
 * belongsTo().primary(): a row whose key is that of its parent, alone or with another column.
 *
 * Until 1.61.0 PostgreSQL refused every insert, and on SQLite and MySQL no row could be read again: the key was looked
 * for in a column with the name of the relation. The table was right, and stays as it is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engines } from './tables.js';
import { project } from './migrationProject.js';

class RkUser { code(db) { db.string(40).primary(); } name(db) { db.string(); } }
class RkProfile { User(db) { db.belongsTo('RkUser', 'user_code').primary(); } about(db) { db.string().nullable(); } }
class RkSeat { User(db) { db.belongsTo('RkUser', 'user_code').primary(); } place(db) { db.integer().primary(); } about(db) { db.string().nullable(); } }
class RkBadge { user_code(db) { db.string(40); } User(db) { db.belongsTo('RkUser', 'user_code').primary(); } about(db) { db.string().nullable(); } }

for (const eng of engines('relation-key')) {
    for (const Profile of [RkProfile, RkBadge]) test(`[${eng.name}] ${Profile === RkBadge ? 'with the column declared too' : 'the relation alone'}`, eng.opts, async () => {
        const { db, Context } = await eng.open([RkUser, RkProfile, RkBadge, RkSeat]);
        const set = (ctx) => ctx[Profile.name];
        for (const code of ['ann', 'bob']) await db.RkUser.insert({ code, name: code.toUpperCase() });
        assert.equal((await set(db).insert({ user_code: 'ann', about: 'one' })).user_code, 'ann');
        const mine = set(db).new();
        mine.User = await db.RkUser.findById('bob');
        await db.saveChanges();
        assert.equal(mine.user_code, 'bob');

        const later = new Context();
        const ann = await set(later).findById('ann');
        assert.deepEqual([ann.about, (await ann.User).name], ['one', 'ANN']);
        ann.about = 'two';
        set(later).remove(await set(later).findById('bob'));
        await later.saveChanges();
        assert.deepEqual(await set(new Context()).orderBy('p => p.user_code').pick('p => p.user_code', 'p => p.about').toList(), [{ user_code: 'ann', about: 'two' }]);
        await assert.rejects(() => set(db).insert({ user_code: 'ann' }), /unique|duplicate/i);
        await db.RkUser.where('u => u.code == $$', 'ann').executeDelete();
        assert.equal(await set(db).count(), 0, 'it goes with its parent');
    });

    test(`[${eng.name}] as one part of a key`, eng.opts, async () => {
        const { db, Context } = await eng.open([RkUser, RkProfile, RkBadge, RkSeat]);
        await db.RkUser.insert({ code: 'ann', name: 'Ann' });
        for (const place of [1, 2]) await db.RkSeat.insert({ user_code: 'ann', place });
        const later = new Context();
        const seat = await later.RkSeat.findById('ann', 2);
        seat.about = 'window';
        await later.saveChanges();
        assert.deepEqual(await db.RkSeat.asNoTracking().orderBy('s => s.place').pluck('about'), [null, 'window']);
        await assert.rejects(() => db.RkSeat.insert({ user_code: 'ann', place: 2 }), /unique|duplicate/i);
    });

    test(`[${eng.name}] the table of an older version is no change`, eng.opts, async (t) => {
        const p = await project(t, eng, ['RkPage', 'RkBook'], {
            RkBook: 'class RkBook { id(db){db.bigint().primary().auto();} }',
            RkPage: "class RkPage { Book(db){db.belongsTo('RkBook','book_id').primary();} text(db){db.string().nullable();} }",
        });
        await p.run(['enable-migrations', 'rowContext']);
        await p.run(['add-migration', 'First', 'rowContext']);
        await p.run(['update-database', 'rowContext']);
        assert.deepEqual(await p.columns('RkPage'), ['book_id', 'text']);
        // As 1.60.3 wrote it: only the relation, which is the key.
        const file = path.join(p.folder, 'rowcontext_contextSnapShot.json'), old = JSON.parse(p.snapshot());
        const page = old.schema.find((e) => e.__name === 'RkPage');
        delete page.book_id; page.Book.primary = true;
        fs.writeFileSync(file, JSON.stringify(old, null, 2));
        assert.match(await p.run(['add-migration', 'Nothing', 'rowContext']), /No changes/);
    });
}

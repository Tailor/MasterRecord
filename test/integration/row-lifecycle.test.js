/**
 * One row through its states: removed before it was ever saved, attached as a whole, read again.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

let saved = null;

class RlTeam {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    members(db) { db.hasMany('RlMember'); }
}
class RlTag {
    id(db) { db.integer().primary().auto(); }
    label(db) { db.string(); }
}
class RlMember {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().notNullable(); }
    n(db) { db.integer().default(7); }
    gone(db) { db.boolean().default(false); }
    twice(db) { db.integer().computed('n * 2'); }
    label(db) { db.string().virtual(); }
    RlTeam(db) { db.belongsTo('RlTeam').nullable(); }
    tags(db) { db.manyToMany('RlTag'); }
    beforeSave() { this.label = 'seen'; }
    afterSave() { if (saved) saved(this); }
}

const open = async (eng) => {
    const { db, Context } = await eng.open([RlTeam, RlTag, RlMember], { setup: (ctx) => ctx.queryFilter('RlMember', 'here', 'm => m.gone == false') });
    await db.RlTeam.insert([{ name: 'red' }, { name: 'blue' }]);
    await db.RlMember.insert([{ name: 'ann', RlTeam: 1 }, { name: 'bob', RlTeam: 1, gone: true }]);
    db.clearChangeTracker();
    return { db, Context };
};

for (const eng of engines('row-lifecycle')) {
    test(`[${eng.name}] a row that is removed before it was saved is left out`, eng.opts, async () => {
        const { db, Context } = await open(eng);
        const made = db.RlMember.new();
        made.name = 'made';
        db.remove(made);
        const added = { name: 'added' };
        db.RlMember.add(added);
        db.RlMember.remove(added);
        assert.equal(db.hasChanges(), false);
        const kept = db.RlMember.new();
        kept.name = 'kept';
        await db.saveChanges();
        assert.deepEqual(await new Context().RlMember.orderBy((m) => m.id).pluck('name'), ['ann', 'kept']);

        // Added again, saved, and removed: now there is a row to delete.
        db.RlMember.add(added);
        await db.saveChanges();
        assert.equal(await db.RlMember.count(), 3);
        db.RlMember.remove(added);
        await db.saveChanges();
        assert.equal(await db.RlMember.count(), 2);
    });

    test(`[${eng.name}] a row that was not read is deleted by its key, when it is there`, eng.opts, async () => {
        const { db, Context } = await open(eng);
        await db.RlTag.insert([{ label: 'a' }, { label: 'b' }, { label: 'c' }, { label: 'd' }]);
        db.clearChangeTracker();
        const made = db.RlTag.new();
        made.id = 1;
        db.RlTag.remove(made);
        assert.equal(db.hasChanges(), true);
        await db.saveChanges();
        const added = { id: 2 };
        db.RlTag.add(added);
        db.RlTag.remove(added);
        const gone = { id: 99 };
        db.RlTag.add(gone);
        db.RlTag.remove(gone);
        await db.saveChanges();
        const other = db.RlTag.new();
        other.id = 3;
        await other.delete();
        assert.deepEqual(await new Context().RlTag.pluck('label'), ['d']);

        // A row that was read has to be there.
        const read = await db.RlTag.first();
        await new Context().RlTag.where((t) => t.id == 4).executeDelete();
        db.RlTag.remove(read);
        await assert.rejects(db.saveChanges(), { name: 'ConcurrencyError' });
    });

    test(`[${eng.name}] a row that is removed while its INSERT runs is deleted by the next save`, eng.opts, async () => {
        const { db } = await open(eng);
        const made = db.RlMember.new();
        made.name = 'made';
        saved = (row) => { saved = null; db.remove(row); };       // written, and not committed yet
        await db.saveChanges();
        assert.equal(await db.RlMember.count(), 2);
        await db.saveChanges();
        assert.equal(await db.RlMember.count(), 1);
    });

    test(`[${eng.name}] attach(row) writes every column of the row`, eng.opts, async () => {
        const { db, Context } = await open(eng);
        const member = await new Context().RlMember.findById(1);
        await db.RlMember.executeUpdate({ name: 'other', n: 1 });
        db.attach(member);
        await db.saveChanges();
        const read = await new Context().RlMember.findById(1);
        assert.deepEqual([read.name, read.n, read.rlteam_id], ['ann', 7, 1]);
    });

    test(`[${eng.name}] reload() reads the foreign key too`, eng.opts, async () => {
        const { db, Context } = await open(eng);
        const member = await db.RlMember.findById(1);
        assert.equal((await member.RlTeam).name, 'red');
        await new Context().RlMember.where((m) => m.id == 1).executeUpdate({ RlTeam: 2, n: 9 });
        await member.reload();
        assert.deepEqual([member.n, member.rlteam_id, (await member.RlTeam).name], [9, 2, 'blue']);

        member.RlTeam = 1;
        await member.reload();
        assert.equal(member.rlteam_id, 2, 'an unsaved parent is gone');
        assert.equal((await member.RlTeam).name, 'blue');

        const made = db.RlMember.new();
        made.name = 'made'; made.RlTeam = 1;
        await db.saveChanges();
        await new Context().RlMember.where((m) => m.name == 'made').executeUpdate({ RlTeam: 2 });
        await made.reload();
        assert.equal(made.rlteam_id, 2);
        await db.saveChanges();
        assert.equal((await new Context().RlMember.findById(made.id)).rlteam_id, 2);
    });

    test(`[${eng.name}] reload() of a row that a query filter hides`, eng.opts, async () => {
        const { db, Context } = await open(eng);
        const member = await db.RlMember.findById(1);
        await new Context().RlMember.where((m) => m.id == 1).executeUpdate({ gone: true });
        await member.reload();
        assert.equal(member.gone, true);
    });

    test(`[${eng.name}] a required field that is emptied is refused with an Error`, eng.opts, async () => {
        const { db } = await open(eng);
        const member = await db.RlMember.findById(1);
        member.name = null;
        await assert.rejects(db.saveChanges(), (error) => error instanceof Error && /RlMember column name is a required Field/.test(error.message));
    });
}

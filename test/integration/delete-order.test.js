/**
 * Rows that are deleted in one save go in the order the database takes them, whatever order they were removed in:
 * a row before the one it points at. The other way round its parent took it along, and its own DELETE found no row.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class DoBoard { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } cards(db) { db.hasMany('DoCard'); } }
class DoTag { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class DoCard {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    DoBoard(db) { db.belongsTo('DoBoard'); }
    tags(db) { db.manyToMany('DoTag'); }
}
class DoNote { id(db) { db.integer().primary().auto(); } version(db) { db.integer().rowVersion(); } DoCard(db) { db.belongsTo('DoCard'); } }
class DoFolder { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } Parent(db) { db.belongsTo('DoFolder', 'parent_id').nullable(); } }
class DoCustomer { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class DoOrder { id(db) { db.integer().primary().auto(); } DoCustomer(db) { db.belongsTo('DoCustomer').onDelete('restrict'); } }

class DoOrg { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } Lead(db) { db.belongsTo('DoPerson', 'lead_id').nullable(); } }
class DoPerson { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } DoOrg(db) { db.belongsTo('DoOrg'); } }
class DoBadge { id(db) { db.integer().primary().auto(); } DoOrg(db) { db.belongsTo('DoOrg'); } }

const all = [DoBoard, DoTag, DoCard, DoNote, DoFolder, DoCustomer, DoOrder];

for (const eng of engines('delete-order')) {
    test(`[${eng.name}] a parent and its children removed in one save, in any order`, eng.opts, async () => {
        const { db } = await eng.open(all);
        for (const order of [['board', 'card', 'note'], ['note', 'card', 'board'], ['card', 'board', 'note'], ['board', 'note']]) {
            const board = await db.DoBoard.insert({ name: 'b' });
            const card = await db.DoCard.insert({ name: 'c', DoBoard: board.id });
            await db.DoNote.insert({ DoCard: card.id });
            const row = {
                board: await db.DoBoard.include((b) => b.cards).findById(board.id),
                card: await db.DoCard.findById(card.id),
                note: await db.DoNote.first(),
            };
            for (const name of order) db.remove(row[name]);
            await db.saveChanges();
            assert.deepEqual([await db.DoBoard.count(), await db.DoCard.count(), await db.DoNote.count()], [0, 0, 0], order.join());
        }
        const board = await db.DoBoard.insert({ name: 'b' });
        await db.DoCard.insert([{ name: 'c', DoBoard: board.id }, { name: 'd', DoBoard: board.id }]);
        const loaded = await db.DoBoard.include((b) => b.cards).findById(board.id);
        db.remove(loaded);
        db.removeRange(loaded.cards);
        await db.saveChanges();
        assert.equal(await db.DoCard.count(), 0);
    });

    test(`[${eng.name}] rows of tables that point at each other go in the order they were removed in`, eng.opts, async () => {
        const { db } = await eng.open([DoOrg, DoPerson, DoBadge]);
        for (const order of [['badge', 'person', 'org'], ['person', 'badge', 'org'], ['person', 'org', 'badge']]) {
            const org = await db.DoOrg.insert({ name: 'o' });
            const person = await db.DoPerson.insert({ name: 'p', DoOrg: org.id });
            const badge = await db.DoBadge.insert({ DoOrg: org.id });
            const row = { org: await db.DoOrg.findById(org.id), person: await db.DoPerson.findById(person.id), badge: await db.DoBadge.findById(badge.id) };
            for (const name of order) db.remove(row[name]);
            await db.saveChanges();
            assert.deepEqual([await db.DoOrg.count(), await db.DoPerson.count(), await db.DoBadge.count()], [0, 0, 0], order.join());
        }
    });

    test(`[${eng.name}] a link that is taken away from a row that is removed`, eng.opts, async () => {
        const { db } = await eng.open(all);
        const board = await db.DoBoard.insert({ name: 'b' });
        const tag = await db.DoTag.insert({ name: 't' });
        const card = db.DoCard.new();
        card.name = 'c'; card.DoBoard = board.id; card.tags = [await db.DoTag.findById(tag.id)];
        await db.saveChanges();
        const loaded = await db.DoCard.first();
        await db.entry(loaded).collection('tags').remove(await db.DoTag.first());
        db.remove(loaded);
        await db.saveChanges();
        assert.deepEqual([await db.DoCard.count(), await db.DoCardDoTag.count(), await db.DoTag.count()], [0, 0, 1]);
    });

    test(`[${eng.name}] a tree of rows of one table`, eng.opts, async () => {
        const { db } = await eng.open(all);
        const add = async (name, parent) => (await db.DoFolder.insert({ name, Parent: parent })).id;
        const root = await add('root', null), a = await add('a', root), b = await add('b', a);
        await add('c', b);
        await add('other', null);
        for (const folder of await db.DoFolder.where((f) => f.name != 'other').orderBy((f) => f.id).toList()) db.remove(folder);
        await db.saveChanges();
        assert.deepEqual(await db.DoFolder.pluck('name'), ['other']);
    });

    test(`[${eng.name}] a parent that the database keeps while it has children`, eng.opts, async () => {
        const { db } = await eng.open(all);
        const customer = await db.DoCustomer.insert({ name: 'ann' });
        await db.DoOrder.insert({ DoCustomer: customer.id });
        db.remove(await db.DoCustomer.first());
        db.remove(await db.DoOrder.first());
        await db.saveChanges();
        assert.deepEqual([await db.DoCustomer.count(), await db.DoOrder.count()], [0, 0]);
    });

    test(`[${eng.name}] a row that somebody else deleted is still a conflict`, eng.opts, async () => {
        const { db, Context } = await eng.open(all);
        const board = await db.DoBoard.insert({ name: 'b' });
        await db.DoCard.insert([{ name: 'c', DoBoard: board.id }, { name: 'd', DoBoard: board.id }]);
        const [first, second] = await db.DoCard.orderBy((c) => c.id).toList();
        await new Context().DoCard.where((c) => c.name == 'd').executeDelete();
        db.remove(await db.DoBoard.first());
        db.remove(second);
        db.remove(first);
        await assert.rejects(db.saveChanges(), { name: 'ConcurrencyError' });
        assert.deepEqual([await db.DoBoard.count(), await db.DoCard.count()], [1, 1], 'nothing of the save is kept');
    });
}

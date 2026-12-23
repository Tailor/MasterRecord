/**
 * A foreign key that is a column of the class and the key of a belongsTo() is
 * one column of the table, as the class declares it. Until 1.54.1 the table
 * got it twice, and creating it failed: "duplicate column name".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class DfOwner {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}
class DfCard {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(); }
    DfOwner(db) { db.belongsTo('DfOwner', 'owner_id'); }
    owner_id(db) { db.integer().nullable(); }
}
class DfNote {
    id(db) { db.integer().primary().auto(); }
    owner_id(db) { db.integer().notNullable(); }
    DfOwner(db) { db.belongsTo('DfOwner', 'owner_id'); }
}

for (const eng of engines('declared-foreign-key')) {
    test(`[${eng.name}] the table has the key once, with its constraint, and rows keep it`, eng.opts, async () => {
        const { db, Context, migration } = await eng.open([DfOwner, DfCard, DfNote]);
        for (const [table, nullable] of [['DfCard', true], ['DfNote', false]]) {
            const columns = await db._SQLEngine.getTableInfo(table);
            const key = columns.filter(c => (c.name || c.COLUMN_NAME) === 'owner_id');
            assert.equal(key.length, 1, table);
            const free = eng.name === 'sqlite' ? key[0].notnull === 0 : String(key[0].is_nullable ?? key[0].IS_NULLABLE).toUpperCase() === 'YES';
            assert.equal(free, nullable, `${table}: as the column is declared`);
        }
        const owner = await db.DfOwner.insert({ name: 'Ann' });
        await assert.rejects(db.DfNote.insert({ owner_id: owner.id + 100 }), 'the constraint of belongsTo() is there');

        const byKey = db.DfCard.new();
        byKey.title = 'by key';
        byKey.owner_id = owner.id;
        const byParent = db.DfCard.new();
        byParent.title = 'by parent';
        byParent.DfOwner = await db.DfOwner.findById(owner.id);
        const without = db.DfCard.new();
        without.title = 'without';
        await db.saveChanges();
        const rows = await new Context().DfCard.include(c => c.DfOwner).orderBy(c => c.id).toList();
        const read = [];
        for (const row of rows) read.push([row.title, row.owner_id ?? null, (await row.DfOwner)?.name ?? null]);
        assert.deepEqual(read.sort(), [['by key', owner.id, 'Ann'], ['by parent', owner.id, 'Ann'], ['without', null, null]]);

        const statements = [];
        db.on('command', (c) => { if (/ALTER|CREATE|DROP/i.test(c.sql)) statements.push(c.sql); });
        migration.context.on('command', (c) => { if (/\b(ALTER|CREATE|DROP) TABLE/i.test(c.sql)) statements.push(c.sql); });
        await migration.syncTable(db.__entities.find(e => e.__name === 'DfCard'));
        assert.deepEqual(statements, [], 'syncTable() finds nothing to change');
        assert.equal(await db.DfCard.count(), 3);
    });

    test(`[${eng.name}] ensureCreated() makes such a table`, eng.opts, async () => {
        const { db } = await eng.open([DfOwner, DfCard, DfNote]);
        for (const table of ['DfNote', 'DfCard']) await db.execute(`DROP TABLE ${eng.quote(table)}`);
        await db.database.databaseCreator.createTables();
        await db.DfCard.insert({ title: 'made' });
        assert.equal(await db.DfCard.count(), 1);
    });
}

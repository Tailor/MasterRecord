/**
 * A partial index declared on the class or the context is made partial by
 * createTable() and ensureCreated(), as a migration's createCompositeIndex()
 * makes it. MySQL has none and refuses, before it makes the table.
 *
 * Until 1.54.1 createTable() left the `where` out: the unique index then
 * covered every row and refused rows it should allow.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

const WHERE = { column: 'state', equals: 'default' };
class PiOnClass {
    id(db) { db.integer().primary().auto(); }
    scope_id(db) { db.integer(); }
    state(db) { db.string(); }
    static compositeIndexes = [{ columns: ['scope_id'], name: 'ux_pi_class', unique: true, where: WHERE }];
}
class PiOnContext {
    id(db) { db.integer().primary().auto(); }
    scope_id(db) { db.integer(); }
    state(db) { db.string(); }
}
const onContext = { before: (db) => { db.compositeIndex(PiOnContext, ['scope_id'], { name: 'ux_pi_context', unique: true, where: "state = 'default'" }); } };

for (const eng of engines('partial')) {
    if (eng.name === 'mysql') {
        test('[mysql] a declared partial index is refused before the table is made', eng.opts, async () => {
            await assert.rejects(() => eng.open([PiOnClass]), /does not support partial\/filtered indexes/);
            const { db } = await eng.open([]);
            assert.equal(await db._SQLEngine.tableExists('PiOnClass'), false);
        });
        continue;
    }

    test(`[${eng.name}] createTable() makes a declared partial index with its where`, eng.opts, async () => {
        const { db } = await eng.open([PiOnClass, PiOnContext], onContext);
        for (const [table, name] of [['PiOnClass', 'ux_pi_class'], ['PiOnContext', 'ux_pi_context']]) {
            const index = (await db.database.listIndexes(table)).find(i => i.name === name);
            assert.equal(index.partial, true, name);
            assert.equal(index.unique, true, name);
            // Two rows that are not the default, and one default for each scope.
            await db[table].insert([{ scope_id: 1, state: 'other' }, { scope_id: 1, state: 'other' }, { scope_id: 1, state: 'default' }, { scope_id: 2, state: 'default' }]);
            await assert.rejects(() => db[table].insert({ scope_id: 1, state: 'default' }), /unique/i, name);
        }
    });

    test(`[${eng.name}] ensureCreated() makes it too`, eng.opts, async () => {
        const { db } = await eng.open([PiOnClass]);
        await db.execute(`DROP TABLE ${eng.quote('PiOnClass')}`);
        // The part of ensureCreated() that makes the tables: a test server's database is there already.
        await db.database.databaseCreator.createTables();
        assert.equal((await db.database.listIndexes('PiOnClass')).find(i => i.name === 'ux_pi_class').partial, true);
    });
}

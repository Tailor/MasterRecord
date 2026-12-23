/**
 * raw() and query filters. A filter cannot be added to SQL that is sent as it
 * was written, so raw() on a filtered entity says that it leaves the filter out.
 *
 * Until 1.54.1 the filter's value was sent along with SQL that has no place for
 * it: SQLite and MySQL answered with an error about too many values, and
 * PostgreSQL gave the rows of every tenant.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class RfDoc {
    id(db) { db.integer().primary().auto(); }
    tenant_id(db) { db.integer(); }
    gone(db) { db.string().nullable(); }
}
class RfPlain {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    gone(db) { db.string().nullable(); }
}
class RfPet {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}
class RfCat {
    lives(db) { db.integer().nullable(); }
}

for (const eng of engines('raw-filter')) {
    const table = (name) => `SELECT * FROM ${eng.quote(name)} ORDER BY id`;

    test(`[${eng.name}] raw() on an entity whose filter has a value asks for ignoreQueryFilters()`, eng.opts, async () => {
        const { db } = await eng.open([RfDoc, RfPlain], {
            setup: (ctx) => {
                ctx.queryFilter('RfDoc', 'tenant', 'd => d.tenant_id == $$', () => 1);
                ctx.queryFilter('RfPlain', 'd => d.gone == null');
            },
        });
        await db.RfDoc.insert([{ tenant_id: 1 }, { tenant_id: 2 }]);
        await db.RfPlain.insert([{ name: 'here', gone: null }, { name: 'gone', gone: 'yes' }]);
        for (const end of ['toList', 'single', 'first']) {
            await assert.rejects(async () => db.RfDoc.raw(table('RfDoc'))[end](), /RfDoc has the query filter 'tenant'.*ignoreQueryFilters\(\)/, end);
        }
        assert.equal((await db.RfDoc.ignoreQueryFilters().raw(table('RfDoc')).toList()).length, 2);
        assert.equal((await db.RfDoc.toList()).length, 1, 'the filter holds for every other read');
        assert.equal((await db.RfPlain.raw(table('RfPlain')).toList()).length, 2, 'a filter without a value: as before');
    });

    test(`[${eng.name}] raw() reads the rows of a derived type`, eng.opts, async () => {
        const { db } = await eng.open([RfPet], { setup: (ctx) => ctx.dbset(RfCat, { extends: 'RfPet' }) });
        await db.RfCat.insert([{ name: 'Tom', lives: 9 }]);
        const [cat] = await db.RfCat.raw(table('RfPet')).toList();
        assert.deepEqual([cat.name, cat.lives], ['Tom', 9]);
    });
}

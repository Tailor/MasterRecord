/**
 * PostgreSQL: a context with `schema: 'x'` has its tables in `x` and nowhere
 * else.
 *
 * Until 1.54.1 its connection looked in `public` as well. A table of the same
 * name there counted as existing: it was not made in the schema, and the
 * context read, wrote and altered the one in `public`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines, context } from './tables.js';

class PsRow {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}
class PsShared {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}
const names = async (db, table) => (await db[table].orderBy('r => r.id').asNoTracking().toList()).map(r => r.name);

for (const eng of engines('pg-schema').filter(e => e.name === 'postgres')) {
    const using = async (settings, work) => {
        class InSchema extends context {
            constructor() { super(); this.env({ ...eng.target(), ...settings }); this.dbset(PsRow); this.dbset(PsShared); }
        }
        const db = new InSchema();
        await db._ensureReady();
        await work(db);
    };
    const drop = (db) => db.execute('DROP SCHEMA IF EXISTS mr_tenant CASCADE');

    test('[postgres] schema: makes and uses its own table beside one of the same name in public', eng.opts, async () => {
        const { db } = await eng.open([PsRow]);
        await drop(db);
        await db.PsRow.insert({ name: 'public' });
        try {
            const { db: tenant } = await eng.open([PsRow], { settings: { schema: 'mr_tenant' } });
            assert.deepEqual(await names(tenant, 'PsRow'), []);
            await tenant.PsRow.insert({ name: 'tenant' });
            await tenant.PsRow.where('r => r.id > 0').executeUpdate({ name: 'tenant 2' });
            assert.deepEqual(await names(tenant, 'PsRow'), ['tenant 2']);
            assert.deepEqual(await names(db, 'PsRow'), ['public']);
        } finally { await drop(db); }
    });

    test('[postgres] schema: a table the schema does not have is an error, not the one in public', eng.opts, async () => {
        const { db } = await eng.open([PsRow, PsShared]);
        await drop(db);
        await db.PsRow.insert({ name: 'public' });
        try {
            await using({ schema: 'mr_tenant' }, async (tenant) => {
                assert.equal(await tenant._SQLEngine.tableExists('PsRow'), false);
                assert.deepEqual(await tenant._SQLEngine.getTableInfo('PsRow'), []);
                await assert.rejects(() => tenant.PsRow.toList(), /PsRow/);
                await assert.rejects(() => tenant.PsRow.insert({ name: 'lost' }), /PsRow/);
            });
            assert.deepEqual(await names(db, 'PsRow'), ['public']);
            // searchPath names public, so there the table in public is used.
            await using({ searchPath: 'mr_tenant,public' }, async (both) => {
                assert.deepEqual(await names(both, 'PsRow'), ['public']);
            });
        } finally { await drop(db); }
    });

    test('[postgres] schema: a name with capitals is the schema that is made', eng.opts, async () => {
        const { db } = await eng.open([PsRow]);
        await db.PsRow.insert({ name: 'public' });
        try {
            const { db: tenant } = await eng.open([PsRow], { settings: { schema: 'MrTenant' } });
            await tenant.PsRow.insert({ name: 'capitals' });
            assert.deepEqual(await db.query('SELECT name FROM "MrTenant"."PsRow"'), [{ name: 'capitals' }]);
            assert.deepEqual(await names(db, 'PsRow'), ['public']);
        } finally { await db.execute('DROP SCHEMA IF EXISTS "MrTenant" CASCADE'); }
    });

    test('[postgres] schema: a new table says when public has one of the same name', eng.opts, async () => {
        const { db } = await eng.open([PsRow]);
        await drop(db);
        const lines = [];
        const { log } = console;
        console.log = (...args) => { lines.push(args.join(' ')); };
        process.env.MR_SILENT_MIGRATIONS = 'false';
        try {
            await eng.open([PsRow], { settings: { schema: 'mr_tenant' } });
        } finally {
            console.log = log;
            process.env.MR_SILENT_MIGRATIONS = 'true';
            await drop(db);
        }
        assert.equal(lines.filter(l => /'PsRow' is made in the schema 'mr_tenant'; 'public' has a table of that name too/.test(l)).length, 1);
    });

    test('[postgres] schema: a user without the right to make schemas uses one that is there', eng.opts, async () => {
        const { db } = await eng.open([PsRow]);
        await drop(db);
        const plain = { schema: 'mr_tenant', user: 'mr_plain', password: 'local-trust' };
        const gone = async () => { await db.execute('DROP OWNED BY mr_plain').catch(() => {}); await db.execute('DROP ROLE IF EXISTS mr_plain'); };
        await gone();
        await db.execute("CREATE ROLE mr_plain LOGIN PASSWORD 'local-trust'");
        try {
            await assert.rejects(() => using(plain, () => {}), /permission denied/);
            const [{ left }] = await db.query("SELECT COUNT(*)::int AS left FROM pg_stat_activity WHERE usename = 'mr_plain'");
            assert.equal(left, 0, 'a connection that failed leaves none open');

            await eng.open([PsRow], { settings: { schema: 'mr_tenant' } });
            await db.execute('GRANT USAGE ON SCHEMA mr_tenant TO mr_plain');
            await db.execute('GRANT ALL ON ALL TABLES IN SCHEMA mr_tenant TO mr_plain');
            await db.execute('GRANT ALL ON ALL SEQUENCES IN SCHEMA mr_tenant TO mr_plain');
            await using(plain, async (tenant) => {
                await tenant.PsRow.insert({ name: 'plain' });
                assert.deepEqual(await names(tenant, 'PsRow'), ['plain']);
                await tenant.close();
            });
        } finally { await drop(db); await gone(); }
    });
}

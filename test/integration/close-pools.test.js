/**
 * What becomes of the shared connections when all are closed, and when their database is dropped. Until 1.62.0, on
 * PostgreSQL, a context that was still open at closeAll() could not be closed ("Called end on pool more than once"),
 * and ensureDeleted() cut off the connection that its own context had left open, which logged two errors.
 *
 * MySQL and PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { engines } from './tables.js';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: masterrecord } = await import('../../MasterRecord.js');
const { closeAll, getPoolStats } = masterrecord.context;

class CpRow { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }

for (const eng of engines('close-pools')) {
    test(`[${eng.name}] contexts that are open at closeAll() can still be closed, and a new one connects again`, eng.opts, async () => {
        const { Context } = await eng.open([CpRow]);
        const [one, two] = [new Context(), new Context()];
        await one.CpRow.insert({ name: 'before' });
        await two.CpRow.count();
        await closeAll();
        await one.close();
        await two.close();

        const next = new Context();
        assert.equal(await next.CpRow.count(), 1);
        await next.close();
    });
}

after(closeAll);

for (const { name, envVar, target } of [
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
]) {
    const opts = { skip: target ? false : `set ${envVar} to run` };
    const database = `mr_close_pools_${process.pid}`;
    /** `fn` with a new database that has one table, and the errors that were logged since. */
    const withDatabase = async (fn) => {
        const contextOn = (settings) => class CpContext extends masterrecord.context {
            constructor() { super(); this.env({ ...target, database, ...settings }); this.dbset(CpRow); }
        };
        const Context = contextOn();
        const first = new Context();
        const { error } = console, logged = [];
        console.error = (...args) => logged.push(args.map(String).join(' '));
        try {
            await first.database.ensureCreated();
            logged.length = 0;      // that the database is missing
            await fn({ first, Context, contextOn, logged });
        } finally {
            await new Context().database.ensureDeleted();
            console.error = error;
        }
    };
    const poolsOf = () => getPoolStats().filter((pool) => pool.dbType === name && pool.key.includes(`/${database}`));

    test(`[${name}] ensureDeleted() closes the idle connections of the database first, and says no error`, opts, () => withDatabase(async ({ first, Context, contextOn, logged }) => {
        const other = new Context();
        await other.CpRow.count();
        await other.close();
        if (name === 'postgres') {
            const Public = contextOn({ schema: 'public' });
            const inSchema = new Public();
            await inSchema.CpRow.count();
            await inSchema.close();
            assert.equal(poolsOf().length, 2, 'a schema has a pool of its own');
        }

        assert.equal(await first.database.ensureDeleted(), true);
        await pause(150);       // a connection that is cut off says so a moment later
        assert.deepEqual(logged, []);
        assert.deepEqual(poolsOf(), []);
    }));

    test(`[${name}] after ensureDeleted() the same context and a new one can make the database again`, opts, () => withDatabase(async ({ first, Context }) => {
        await first.CpRow.insert({ name: 'old' });
        await first.database.ensureDeleted();
        await first.database.ensureCreated();
        assert.equal(await first.CpRow.count(), 0);
        await first.CpRow.insert({ name: 'new' });
        await first.close();

        const next = new Context();
        assert.deepEqual((await next.CpRow.toList()).map((row) => row.name), ['new']);
        await next.close();
    }));

    test(`[${name}] a pool that another context still uses is left to it`, opts, () => withDatabase(async ({ first, Context }) => {
        const other = new Context();
        await other.CpRow.count();
        await first.database.ensureDeleted();
        assert.equal(poolsOf().length, 1);
        await other.close();
    }));
}

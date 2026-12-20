/**
 * schema.createDatabase() makes the database on the server the context names. Before 1.48 it always spoke MySQL: on
 * PostgreSQL it waited for that connection to time out, logged an error and created nothing.
 *
 * MySQL and PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: masterrecord } = await import('../../MasterRecord.js');
process.env.master = process.env.master || 'testing';

const own = (target) => target && { ...target, database: `mr_create_database_${process.pid}` };
const ENGINES = [
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: own(mysqlTarget()) },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: own(postgresTarget()) },
];

after(async () => { await masterrecord.context.closeAll(); });

for (const eng of ENGINES) {
    test(`${eng.name}: createDatabase() creates the missing database, and leaves an existing one alone`, { skip: eng.target ? false : `set ${eng.envVar} to run` }, async () => {
        const logged = [], error = console.error;
        console.error = (...args) => { logged.push(args.join(' ')); };
        class createDatabaseContext extends masterrecord.context { constructor() { super(); this.env(eng.target); } }
        let ctx;
        try {
            const first = new masterrecord.schema(createDatabaseContext);
            await first.createDatabase();
            ctx = new createDatabaseContext();
            assert.equal(await ctx.database.canConnect(), true);
            await new masterrecord.schema(createDatabaseContext).createDatabase();
            assert.equal(await ctx.database.canConnect(), true);
            assert.deepEqual(logged.filter((line) => /Failed to create database/.test(line)), []);
        } finally {
            console.error = error;
            if (ctx) await ctx.database.ensureDeleted();
        }
    });
}

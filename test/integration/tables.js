/**
 * Contexts on the three engines, with their tables made anew.
 *
 * SQLite always runs, in a file of its own; MySQL and PostgreSQL run when
 * MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 *
 *   for (const eng of engines('dates')) test(`[${eng.name}] ...`, eng.opts, async () => {
 *       const { db } = await eng.open([Parent, Child]);
 */
import { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';
import context from '../../context.js';
import schema from '../../Migrations/schema.js';

process.env.MR_SILENT_MIGRATIONS = 'true';
// Close every pool the contexts opened, or the MySQL/PostgreSQL pools keep the process alive.
after(() => context.closeAll());

/** @param {string} label - Names the SQLite files of the test file that asks. */
export function engines(label) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `masterrecord-${label}-`));
    process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
    let files = 0;
    return [
        { name: 'sqlite', target: () => ({ type: 'better-sqlite3', connection: path.join(root, `${++files}.sqlite`) }) },
        { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget },
        { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget },
    ].map(({ name, envVar, target }) => {
        const quote = name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
        return {
            name,
            quote,
            target,
            opts: { skip: !envVar || target() ? false : `set ${envVar} to run` },

            /**
             * A context class, its tables and one context.
             * @param {Function[]} entities - Parents before their children
             * @param {{ settings?: object, before?: Function, setup?: Function }} [options] - Added to the connection's
             *   settings; called with the context in its constructor, before and after the dbset() calls
             */
            async open(entities, { settings = {}, before, setup } = {}) {
                const config = { ...target(), ...settings };
                class Tables extends context {
                    constructor() {
                        super();
                        this.env(config);
                        if (before) before(this);
                        for (const entity of entities) this.dbset(entity);
                        if (setup) setup(this);
                    }
                }
                const db = new Tables();
                await db._ensureReady();
                class Migration extends schema {}
                const migration = new Migration(Tables);
                for (const entity of [...db.__entities].reverse()) await db.execute(`DROP TABLE IF EXISTS ${quote(entity.__name)}`);
                for (const entity of db.__entities) await migration.createTable(entity);
                return { db, Context: Tables, migration, config };
            },
        };
    });
}

export { context };

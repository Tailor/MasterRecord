/**
 * A script that is run by a shell which goes on after an error, as sqlite3 and psql do.
 *
 * Until 1.61.0 it recorded a migration although one of its statements had failed: the rest of it stayed
 * done, what failed never came, and update-database had nothing to do any more. On PostgreSQL and SQLite a
 * migration of a script is now applied as a whole or not at all, and none after it. MySQL has no
 * transaction for its DDL: its client stops at the first error by itself.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { context, engines } from './tables.js';
import { runner } from './migrationRunner.js';

const TABLES = ['SfItem', '_masterrecord_migrations', '_masterrecord_migrations_run'];
const first = async function up() {
    const field = (name, more) => ({ name, type: 'integer', nullable: true, ...more });
    await this.createTable({ __name: 'SfItem', id: field('id', { primary: true, auto: true, nullable: false }), code: field('code', { type: 'string' }), n: field('n') });
};

/** As the shell does it: one statement after the other on one connection, whatever becomes of them. A body between dollar signs is one with its statement. */
async function runInShell(db, sql) {
    const statements = sql.split('\n').filter(line => !/^--/.test(line)).join('\n').match(/(?:\$(\w+)\$[\s\S]*?\$\1\$|'[^']*'|[^;'$])+;/g).map(s => s.trim());
    const errors = [];
    const client = db.isPostgres ? await db._SQLEngine.pool.connect() : null;
    try {
        for (const statement of statements) {
            try { await (client ? client.query(statement) : db.execute(statement)); } catch (error) { errors.push(error.message); if (db.isMySQL) break; }
        }
    } finally { client?.release(); }
    return errors;
}

for (const eng of engines('script-that-fails')) {
    const q = eng.quote, T = q('SfItem');
    const rows = async function up() { await this.context.execute(`INSERT INTO ${T} (code, n) VALUES ('a;b', 1), ('a;b', 2)`); };
    /** The third migration, which the rows of the second one refuse, and what stops it. */
    const CASES = {
        'an index': [/unique|duplicate/i, async function up() {
            await this.addColumn({ tableName: 'SfItem', name: 'third', type: 'integer', nullable: true, default: 5 });
            await this.createIndex({ tableName: 'SfItem', columnName: 'code', indexName: 'ux_sf', unique: true });
            await this.dropColumn({ tableName: 'SfItem', name: 'n' });
        }],
        'a row': [/unique|duplicate/i, async function up() {
            await this.addColumn({ tableName: 'SfItem', name: 'third', type: 'integer', nullable: true });
            await this.context.execute(`INSERT INTO ${T} (id, code) VALUES (1, 'c')`);
            await this.dropColumn({ tableName: 'SfItem', name: 'n' });
        }],
        'a rule': [/check|constraint/i, async function up() {
            await this.addCheck({ tableName: 'SfItem', name: 'n', check: 'n < 2', checkName: 'ck_sf' });
            await this.dropColumn({ tableName: 'SfItem', name: 'code' });
        }],
    };
    for (const [name, [refused, third]] of Object.entries(CASES)) test(`[${eng.name}] ${name} that the rows refuse`, eng.opts, async (t) => {
        const config = eng.target();
        class SfContext extends context { constructor() { super(); this.env(config); } }
        const db = new SfContext();
        await db._ensureReady();
        const drop = async () => { for (const table of TABLES) await db.execute(`DROP TABLE IF EXISTS ${q(table)}`); };
        await drop();
        t.after(drop);
        const last = async function up() { await this.addColumn({ tableName: 'SfItem', name: 'fourth', type: 'integer', nullable: true }); };
        const ups = [first, rows, third, last];
        const state = async () => ({
            applied: (await db.database.getAppliedMigrations()).length, columns: (await db._SQLEngine.getTableInfo('SfItem')).map(c => c.name).sort(),
            rows: Number((await db.query(`SELECT COUNT(*) AS n FROM ${T}`))[0].n), indexes: (await db.database.listIndexes('SfItem')).filter(i => /^ux_/.test(i.name)).length,
        });

        const { sql } = await runner(db, ups).generateScript();
        const errors = await runInShell(db, sql);
        assert.match(errors[0], refused);
        const now = await state();
        assert.deepEqual([now.applied, now.rows, now.indexes], [2, 2, 0], errors.join('\n'));
        if (!db.isMySQL) assert.deepEqual(now.columns, ['code', 'id', 'n']);
        if (db.isMySQL) return;

        // Mended, the rest comes by the command, and a new script is taken as a whole.
        await db.execute(`DELETE FROM ${T}`);
        await runner(db, ups).migrate();
        assert.equal((await state()).applied, 4);
        await drop();
        assert.deepEqual(await runInShell(db, (await runner(db, [first, third, last]).generateScript()).sql), []);
        assert.equal((await state()).applied, 3);
    });
}

/**
 * addForeignKey() and dropForeignKey(), new in 1.61.0, and what addColumn() does for a relation.
 *
 * Until 1.61.0 a relation that was added or taken away in a class changed the column and not the foreign key,
 * and on SQLite a required one was added without its foreign key.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { context, engines } from './tables.js';
import { runner, runScript } from './migrationRunner.js';
import schema from '../../Migrations/schema.js';

const id = { name: 'id', type: 'integer', primary: true, auto: true, nullable: false };
const number = (name, more = {}) => ({ name, type: 'integer', nullable: true, ...more });
const TABLES = ['FkPage', 'FkBook', '_masterrecord_migrations'];
const link = { tableName: 'FkPage', column: 'book_id', refTable: 'FkBook' };

for (const eng of engines('foreign-keys')) {
    const q = eng.quote;
    const open = async (t) => {
        const config = eng.target();
        class FkContext extends context { constructor() { super(); this.env(config); } }
        const db = new FkContext();
        await db._ensureReady();
        const drop = async () => { for (const name of TABLES) await db.execute(`DROP TABLE IF EXISTS ${q(name)}`); };
        await drop();
        t.after(drop);
        const page = (book) => db.execute(`INSERT INTO ${q('FkPage')} (book_id) VALUES (${book})`);
        return {
            db, drop, page, config,
            /** 'none', or what happens to the page when its book goes */
            rule: async () => {
                try { await page(99); await db.execute(`DELETE FROM ${q('FkPage')} WHERE book_id = 99`); return 'none'; } catch { /* there is a foreign key */ }
                await db.execute(`INSERT INTO ${q('FkBook')} (id) VALUES (50)`);
                await page(50);
                try { await db.execute(`DELETE FROM ${q('FkBook')} WHERE id = 50`); } catch { await db.execute(`DELETE FROM ${q('FkPage')} WHERE book_id = 50`); await db.execute(`DELETE FROM ${q('FkBook')} WHERE id = 50`); return 'refused'; }
                const left = await db.query(`SELECT id FROM ${q('FkPage')} WHERE book_id IS NULL`);
                await db.execute(`DELETE FROM ${q('FkPage')} WHERE book_id IS NULL`);
                return left.length ? 'set null' : 'cascade';
            },
            indexes: async () => (await db.database.listIndexes('FkPage')).filter(i => i.columns.join() === 'book_id').map(i => i.name).sort(),
            script: async (ups) => (await runner(db, ups).generateScript(null, null, { appliedMigrations: await db.database.getAppliedMigrations() })).sql,
        };
    };
    const tables = async function up() {
        await this.createTable({ __name: 'FkBook', id });
        await this.createTable({ __name: 'FkPage', id, book_id: number('book_id') });
    };
    const both = async (p, ups, rows, look) => {
        for (const how of ['the command', 'the script']) {
            await p.drop();
            await runner(p.db, ups.slice(0, 1)).migrate();
            await rows();
            if (how === 'the command') await runner(p.db, ups).migrate(); else await runScript(p.db, await p.script(ups));
            await look(how);
        }
    };

    test(`[${eng.name}] a foreign key comes, gets another rule, and goes`, eng.opts, async (t) => {
        const p = await open(t);
        const add = (onDelete) => async function up() { await this.addForeignKey({ ...link, ...(onDelete && { onDelete }) }); };
        const drop = (more) => async function up() { await this.dropForeignKey({ tableName: 'FkPage', column: 'book_id', ...more }); };
        const steps = [[add(), 'cascade', 1], [drop(), 'none', 1], [add('SET NULL'), 'set null', 1], [add('SET NULL'), 'set null', 1], [drop({ withIndex: true }), 'none', 0], [add('RESTRICT'), 'refused', 1]];
        for (let n = 1; n <= steps.length; n++) {
            const [, rule, indexes] = steps[n - 1];
            await both(p, [tables, ...steps.slice(0, n).map(([up]) => up)], async () => {
                await p.db.execute(`INSERT INTO ${q('FkBook')} (id) VALUES (1)`);
                await p.page(1);
            }, async (how) => {
                assert.deepEqual([await p.rule(), (await p.indexes()).length], [rule, indexes], `${how}, ${n} steps`);
                assert.deepEqual((await p.db.query(`SELECT book_id FROM ${q('FkPage')}`)).map(r => r.book_id), [1], 'the row is still there');
            });
        }
    });

    test(`[${eng.name}] a row without a parent stops addForeignKey(), and nothing is lost`, eng.opts, async (t) => {
        const p = await open(t);
        const ups = [tables, async function up() { await this.addForeignKey(link); }];
        await runner(p.db, ups.slice(0, 1)).migrate();
        for (const book of [7, 8, 'NULL']) await p.page(book);
        await assert.rejects(runner(p.db, ups).migrate(), (error) => /FkPage/.test(`${error.message} ${error.cause?.message}`) && /book_id/.test(`${error.message} ${error.cause?.message}`));
        assert.equal((await p.db.query(`SELECT * FROM ${q('FkPage')}`)).length, 3);
        assert.equal((await p.db.database.getAppliedMigrations()).length, 1);
        await p.db.execute(`UPDATE ${q('FkPage')} SET book_id = NULL`);
        await runner(p.db, ups).migrate();
        await assert.rejects(p.page(7));
    });

    test(`[${eng.name}] what is asked for wrongly says so`, eng.opts, async (t) => {
        const p = await open(t);
        const fails = async (up, message) => { await p.drop(); await assert.rejects(runner(p.db, [tables, up]).migrate(), (error) => message.test(`${error.message} ${error.cause?.message}`)); };
        await fails(async function up() { await this.addForeignKey({ tableName: 'FkPage', column: 'book_id' }); }, /addForeignKey requires \{ tableName, column, refTable \}/);
        await fails(async function up() { await this.addForeignKey({ ...link, refTable: 'FkShelf' }); }, /FkShelf/);

        // Outside a run nothing comes after it that could still make the table.
        await p.drop();
        await runner(p.db, [tables]).migrate();
        class FkScript extends context { constructor() { super(); this.env(p.config); } }
        const script = new (class extends schema {})(FkScript);
        await script._ensureReady();
        await assert.rejects(script.addForeignKey({ ...link, refTable: 'FkShelf' }), /there is no such table/);
        await script.addForeignKey(link);
        await assert.rejects(p.page(99), /foreign key/i);
    });

    test(`[${eng.name}] a relation that is added has its foreign key and its index`, eng.opts, async (t) => {
        const p = await open(t);
        const first = async function up() { await this.createTable({ __name: 'FkBook', id }); await this.createTable({ __name: 'FkPage', id, n: number('n') }); };
        const book = (more) => ({ tableName: 'FkPage', name: 'Book', type: 'integer', relationshipType: 'belongsTo', foreignKey: 'book_id', foreignTable: 'FkBook', nullable: true, ...more });
        for (const more of [{}, { nullable: false, default: 1 }]) {
            await both(p, [first, async function up() { await this.addColumn(book(more)); }], () => p.db.execute(`INSERT INTO ${q('FkBook')} (id) VALUES (1)`), async (how) => {
                assert.deepEqual([await p.rule(), (await p.indexes()).length], ['cascade', 1], `${how}: ${JSON.stringify(more)}`);
            });
        }
    });
}

for (const eng of engines('foreign-keys-other')) {
    if (eng.name === 'mysql') test('[mysql] the script finds a rule without a name after the table has got another one', eng.opts, async (t) => {
        const config = eng.target();
        class FkContext extends context { constructor() { super(); this.env(config); } }
        const db = new FkContext();
        await db._ensureReady();
        const names = ['FkRule', 'FkRuled', '_masterrecord_migrations'];
        const drop = async () => { for (const name of names) await db.execute(`DROP TABLE IF EXISTS \`${name}\``); };
        const ups = [
            async function up() { await this.createTable({ __name: 'FkRule', id, n: number('n') }); await this.context.execute('ALTER TABLE FkRule ADD CHECK (n > 5)'); },
            async function up() { await this.renameTable({ tableName: 'FkRule', newName: 'FkRuled' }); await this.renameColumn({ tableName: 'FkRuled', name: 'n', newName: 'm' }); },
        ];
        t.after(drop);
        await drop();
        await runner(db, ups.slice(0, 1)).migrate();
        await runScript(db, (await runner(db, ups).generateScript(null, null, { appliedMigrations: await db.database.getAppliedMigrations() })).sql);
        await db.execute('INSERT INTO FkRuled (m) VALUES (6)');
        await assert.rejects(db.execute('INSERT INTO FkRuled (m) VALUES (1)'), /constraint/i);
    });

    if (eng.name === 'postgres') test('[postgres] the script for a new database indexes the search again in the language it began with', eng.opts, async (t) => {
        const config = eng.target();
        class FkContext extends context { constructor() { super(); this.env(config); } }
        const db = new FkContext();
        await db._ensureReady();
        const drop = async () => { for (const name of ['FkDoc', '_masterrecord_migrations']) await db.execute(`DROP TABLE IF EXISTS "${name}"`); };
        t.after(drop);
        await drop();
        const ups = [
            async function up() { await this.createTable({ __name: 'FkDoc', id, title: { name: 'title', type: 'string', nullable: true } }); await this.createFullTextIndex({ tableName: 'FkDoc', columns: ['title'], language: 'simple', config: 'simple' }); },
            async function up() { await this.rebuildFullTextIndex({ tableName: 'FkDoc', columns: ['title'] }); },
        ];
        const { sql } = await runner(db, ups).generateScript(null, null, { appliedMigrations: [] });
        assert.doesNotMatch(sql, /'english'/);
        await runScript(db, sql);
        await db.execute(`INSERT INTO "FkDoc" (title) VALUES ('the running')`);
    });
}

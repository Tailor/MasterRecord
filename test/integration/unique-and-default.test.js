/**
 * What alterColumn(), dropColumn() and addColumn() do with unique() and default() where the tables have
 * something that add-migration did not write: another name, a constraint or trigger made by hand, or rows
 * that do not fit. generated-migrations-unique-default.test.js has the migrations that it writes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { context, engines } from './tables.js';
import { runner, runScript } from './migrationRunner.js';
import { isUniqueIn, withoutColumn } from '../../Migrations/sqliteRebuild.js';
import { withColumns } from '../../Migrations/guards.js';

const id = { name: 'id', type: 'integer', primary: true, auto: true, nullable: false };
const text = (name, more = {}) => ({ name, type: 'string', typeSize: 40, nullable: true, ...more });
const code = (more = {}) => ({ tableName: 'UdItem', ...text('code', more) });
const TABLES = ['UdItem', '_masterrecord_migrations'];

for (const eng of engines('unique-default')) {
    const q = eng.quote;
    const open = async (t) => {
        const config = eng.target();
        class UdContext extends context { constructor() { super(); this.env(config); } }
        const db = new UdContext();
        await db._ensureReady();
        const drop = async () => { for (const name of TABLES) await db.execute(`DROP TABLE IF EXISTS ${q(name)}`); };
        await drop();
        t.after(drop);
        const rows = async () => (await db.query(`SELECT * FROM ${q('UdItem')} ORDER BY id`)).map(({ id: _id, ...row }) => row);
        return {
            db, drop, rows,
            insert: (row) => db.execute(`INSERT INTO ${q('UdItem')} (${Object.keys(row).map(q)}) VALUES (${Object.values(row).map(v => `'${v}'`)})`),
            uniques: async () => (await db.database.listIndexes('UdItem')).filter(i => i.unique).map(i => i.columns.join('+')).sort(),
            script: async (ups) => (await runner(db, ups).generateScript(null, null, { appliedMigrations: await db.database.getAppliedMigrations() })).sql,
        };
    };
    const table = (...columns) => async function up() { await this.createTable({ __name: 'UdItem', id, ...Object.fromEntries(columns.map(column => [column.name, column])) }); };
    /** The migrations after the first one, which was the only one then, on a table with these rows: by the command and by the script. */
    const both = async (p, ups, rows, look) => {
        for (const how of ['the command', 'the script']) {
            await p.drop();
            await runner(p.db, ups.slice(0, 1)).migrate();
            for (const row of rows) await p.insert(row);
            if (how === 'the command') await runner(p.db, ups).migrate(); else await runScript(p.db, await p.script(ups));
            await look(how);
        }
    };

    test(`[${eng.name}] a unique column that got another name is no longer unique`, eng.opts, async (t) => {
        const p = await open(t);
        const steps = [
            async function up() { await this.renameColumn({ tableName: 'UdItem', name: 'nick', newName: 'name' }); },
            async function up() { await this.renameColumn({ tableName: 'UdItem', name: 'name', newName: 'code' }); },
            async function up() { await this.alterColumn(code({ unique: false })); },
        ];
        await both(p, [table(text('nick', { unique: true })), ...steps], [{ nick: 'x' }], async (how) => {
            assert.deepEqual([await p.rows(), await p.uniques()], [[{ code: 'x' }], []], how);
        });
        await p.drop();
        await runner(p.db, [table(text('code')), ...steps]).migrate();
        assert.deepEqual(await p.uniques(), []);
    });

    test(`[${eng.name}] what is unique without unique() stays`, eng.opts, async (t) => {
        const p = await open(t);
        const ups = [table(text('code', { unique: true }), text('other')),
            async function up() {
                await this.createIndex({ tableName: 'UdItem', columnName: 'code', indexName: 'ux_code', unique: true });
                await this.createCompositeIndex({ tableName: 'UdItem', columns: ['code', 'other'], indexName: 'ux_both', unique: true });
            },
            async function up() { await this.alterColumn(code({ unique: false })); }];
        await both(p, ups, [{ code: 'x' }], async (how) => assert.deepEqual(await p.uniques(), ['code', 'code+other'], how));
    });

    test(`[${eng.name}] alterColumn() that does not say unique changes nothing there`, eng.opts, async (t) => {
        const p = await open(t);
        const ups = [table(text('code', { unique: true })), async function up() { await this.alterColumn(code({ typeSize: 60 })); }, async function up() { await this.alterColumn(code({ typeSize: 70, unique: true })); }];
        await both(p, ups, [{ code: 'x' }], async (how) => assert.deepEqual(await p.uniques(), ['code'], how));
    });

    test(`[${eng.name}] a unique() that the rows do not fit`, eng.opts, async (t) => {
        const p = await open(t);
        const ups = [table(text('code'), text('other')), async function up() { await this.alterColumn(code({ unique: true })); }];
        await runner(p.db, ups).migrate('Step1');
        // NULL is in as many rows as one likes.
        for (const row of [{ code: 'x' }, { code: 'x' }, { other: 'a' }, { other: 'b' }]) await p.insert(row);
        const rows = await p.rows();
        await assert.rejects(runner(p.db, ups).migrate(), /UdItem\.code cannot be unique: 1 value of it is in more than one row\. No row was changed/);
        assert.deepEqual([await p.rows(), await p.uniques(), (await p.db.database.getAppliedMigrations()).length], [rows, [], 1]);
        await p.db.execute(`UPDATE ${q('UdItem')} SET ${q('code')} = 'y' WHERE id = 2`);
        await runner(p.db, ups).migrate();
        assert.deepEqual([(await p.rows()).length, await p.uniques()], [4, ['code']]);
    });

    test(`[${eng.name}] values that are the same only in the new type do not fit either`, eng.opts, async (t) => {
        const p = await open(t);
        const ups = [table(text('code')), async function up() { await this.alterColumn({ tableName: 'UdItem', name: 'code', type: 'integer', nullable: true, unique: true }); }];
        await runner(p.db, ups).migrate('Step1');
        for (const value of ['1', '01']) await p.insert({ code: value });
        await assert.rejects(runner(p.db, ups).migrate(), (error) => /unique|duplicate/i.test(`${error.message} ${error.cause?.message}`));
        assert.deepEqual((await p.rows()).length, 2);
        // MySQL does one statement after the other; the change of the column is one of them.
        assert.deepEqual([(await p.rows()).map(r => r.code), await p.uniques()], [['1', '01'], []]);
    });

    test(`[${eng.name}] a unique column of a table with rows comes back empty`, eng.opts, async (t) => {
        const p = await open(t);
        const ups = [table(text('code', { unique: true }), text('other', { unique: true })), async function up() { await this.dropColumn({ tableName: 'UdItem', name: 'code' }); }, async function up() { await this.addColumn(code({ unique: true })); }];
        await both(p, ups, [{ code: 'x', other: 'a' }, { code: 'y', other: 'b' }], async (how) => {
            assert.deepEqual([await p.rows(), await p.uniques()], [[{ other: 'a', code: null }, { other: 'b', code: null }], ['code', 'other']], how);
        });
    });

    test(`[${eng.name}] a migration of an older version takes no unique() and default() of the class from a new database`, eng.opts, async (t) => {
        const p = await open(t);
        const old = async function up() { await this.alterColumn(code({ typeSize: 30, unique: false })); };
        const gives = async () => { await p.insert({ other: 'a' }); const [row] = await p.rows(); return row.code; };
        await runner(p.db, [table(text('code', { unique: true, default: 'x' }), text('other')), old]).migrate();
        assert.deepEqual([await gives(), await p.uniques()], ['x', ['code']]);
        // One of this version that comes after it does.
        await p.drop();
        await runner(p.db, [table(text('code'), text('other')), old, async function up() { await this.alterColumn(code({ unique: true, default: 'y' })); }, async function up() { await this.alterColumn(code({ unique: false })); }]).migrate();
        assert.deepEqual([await gives(), await p.uniques()], [null, []]);
    });

    test(`[${eng.name}] what an older version left is repaired by saying the column again`, eng.opts, async (t) => {
        const p = await open(t);
        const ups = [table(text('code'), text('plan'), text('was', { unique: true, default: 'x' })), async function up() {
            await this.alterColumn({ tableName: 'UdItem', name: 'code', type: 'string', nullable: true, unique: true });
            await this.alterColumn({ tableName: 'UdItem', name: 'plan', type: 'string', nullable: true, default: 'free' });
            await this.alterColumn({ tableName: 'UdItem', name: 'was', type: 'string', nullable: true, unique: false });
        }];
        await both(p, ups, [{ code: 'a' }], async (how) => {
            await p.insert({ code: 'b' });
            assert.deepEqual([await p.rows(), await p.uniques()], [[{ code: 'a', plan: null, was: 'x' }, { code: 'b', plan: 'free', was: null }], ['code']], how);
        });
    });

    test(`[${eng.name}] a computed column becomes unique by its new values`, eng.opts, async (t) => {
        const p = await open(t);
        const size = (more) => ({ tableName: 'UdItem', name: 'size', type: 'integer', nullable: true, ...more });
        const ups = [table(text('code'), { ...size({ computedSql: 'length(code) * 0' }) }), async function up() { await this.alterColumn(size({ computedSql: 'length(code)', unique: true })); }];
        await both(p, ups, [{ code: 'x' }, { code: 'xy' }], async (how) => assert.deepEqual([(await p.rows()).map(row => row.size), await p.uniques()], [[1, 2], ['size']], how));
    });

    test(`[${eng.name}] a column that is not there cannot become unique`, eng.opts, async (t) => {
        const p = await open(t);
        const ups = [table(text('code')), async function up() { await this.alterColumn({ ...code({ unique: true }), name: 'coed' }); }];
        await runner(p.db, ups).migrate('Step1');
        for (let i = 0; i < 2; i++) await p.insert({ code: 'x' });
        await assert.rejects(runner(p.db, ups).migrate(), (error) => /coed/.test(`${error.message} ${error.cause?.message}`) && !/in more than one row/.test(error.message));
    });

    if (eng.name !== 'sqlite') continue;

    test('[sqlite] a unique column that a trigger uses is not dropped', async (t) => {
        const p = await open(t);
        const ups = [table(text('code', { unique: true })), async function up() { await this.createGuard({ tableName: 'UdItem', name: 'ud_guard', on: ['insert'], refuseWhen: { column: 'code', equals: 'no' }, message: 'no' }); },
            async function up() { await this.dropColumn({ tableName: 'UdItem', name: 'code' }); }];
        await runner(p.db, ups).migrate('Step2');
        await p.insert({ code: 'x' });
        await assert.rejects(runner(p.db, ups).migrate(), /the trigger 'ud_guard_insert' uses UdItem\.code\. Drop it first/);
        assert.deepEqual([await p.rows(), await p.uniques()], [[{ code: 'x' }], ['code']]);
        await assert.rejects(p.insert({ code: 'no' }), /no/);
    });

    test('[sqlite] a unique relation that has to be there comes with its foreign key', async (t) => {
        const p = await open(t);
        const boss = { tableName: 'UdItem', name: 'Boss', type: 'integer', nullable: false, unique: true, relationshipType: 'belongsTo', foreignKey: 'boss_id', foreignTable: 'UdItem' };
        await runner(p.db, [table(text('code')), async function up() { await this.addColumn(boss); }]).migrate();
        const [{ sql }] = await p.db.query("SELECT sql FROM sqlite_schema WHERE name = 'UdItem'", []);
        assert.match(sql, /boss_id\W+INTEGER NOT NULL UNIQUE REFERENCES \W*UdItem/);
    });

    test('[sqlite] a UNIQUE of the table goes with its column, and all else stays', async (t) => {
        const p = await open(t);
        await p.db.execute(`CREATE TABLE UdItem (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT /* , */, "a, b" TEXT DEFAULT ',' CHECK ("a, b" <> 'code'), UNIQUE ("a, b", code), CONSTRAINT "u, 2" UNIQUE (code), CHECK (id > 0))`);
        await p.insert({ code: 'x' });
        await runner(p.db, [async function up() { await this.dropColumn({ tableName: 'UdItem', name: 'code' }); }]).migrate();
        assert.deepEqual([await p.rows(), await p.uniques()], [[{ 'a, b': ',' }], []]);
        const [{ sql }] = await p.db.query("SELECT sql FROM sqlite_schema WHERE name = 'UdItem'", []);
        assert.match(sql, /CHECK \("a, b" <> 'code'\), CHECK \(id > 0\)\)$/);
    });

    test('[sqlite] a script that is run on after an error loses no row', async (t) => {
        const p = await open(t);
        const steps = {
            'a value twice': async function up() { await this.alterColumn(code({ unique: true })); },
            'a rule that a row breaks': async function up() { await this.addCheck({ tableName: 'UdItem', check: "code <> 'x'" }); },
            'a value that cannot be worked out': async function up() { await this.addColumn({ tableName: 'UdItem', name: 'size', type: 'integer', nullable: true, computedSql: "json_extract(code, '$.size')" }); },
        };
        for (const [name, step] of Object.entries(steps)) {
            await p.drop();
            const ups = [table(text('code')), step];
            await runner(p.db, ups).migrate('Step1');
            for (let i = 0; i < 2; i++) await p.insert({ code: 'x' });
            const failed = [];
            for (const statement of (await p.script(ups)).split(/;\n/).filter(s => s.trim())) { try { await p.db.execute(statement); } catch (error) { failed.push(error.message); } }
            assert.match(failed[0], /UNIQUE constraint failed|CHECK constraint failed|malformed JSON/, name);
            assert.deepEqual([await p.rows(), await p.uniques()], [[{ code: 'x' }, { code: 'x' }], []], name);
        }
    });

    test('[sqlite] no script for a table that SQLite does not take', async (t) => {
        const p = await open(t);
        const ups = [table(text('code')), async function up() { await this.addColumn({ tableName: 'UdItem', name: 'size', type: 'integer', nullable: true, computedSql: 'length(cdoe)' }); }];
        await runner(p.db, ups).migrate('Step1');
        await assert.rejects(p.script(ups), /no such column: cdoe/);
    });
}

test('the text of a table without a column', () => {
    const sql = 'CREATE TABLE "T" ([a] TEXT UNIQUE, [b] TEXT REFERENCES "U" ("a") UNIQUE, c TEXT, CONSTRAINT x UNIQUE (c, d), d)';
    assert.deepEqual(['a', 'B', 'c', 'd', 'e', 'U'].map(name => isUniqueIn(sql, name)), [true, true, true, true, false, false]);
    assert.equal(withoutColumn(sql, 'A'), 'CREATE TABLE "T" ([b] TEXT REFERENCES "U" ("a") UNIQUE, c TEXT, CONSTRAINT x UNIQUE (c, d), d)');
    assert.equal(withoutColumn(sql, 'd'), 'CREATE TABLE "T" ([a] TEXT UNIQUE, [b] TEXT REFERENCES "U" ("a") UNIQUE, c TEXT)');
    assert.equal(withoutColumn(sql, 'nothing'), sql);
});

test('a condition with other names for its columns', () => {
    const condition = { all: [{ column: 'a', isNull: true }, { not: { any: [{ column: 'b', equals: 'a' }, true] } }, { exists: { tableName: 'T', match: { a: 'b' } } }] };
    const seen = [];
    assert.deepEqual(withColumns(condition, (table, name) => { seen.push([table, name]); return name; }), condition);
    assert.deepEqual(seen, [[null, 'a'], [null, 'b'], ['T', 'a'], [null, 'b']]);
    assert.deepEqual(withColumns(condition, (table, name) => `${table ?? 'row'}_${name}`),
        { all: [{ column: 'row_a', isNull: true }, { not: { any: [{ column: 'row_b', equals: 'a' }, true] } }, { exists: { tableName: 'T', match: { T_a: 'row_b' } } }] });
});

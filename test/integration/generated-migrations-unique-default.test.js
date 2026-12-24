/**
 * Generated migrations in which a unique() or a default() comes, goes or changes.
 *
 * Until 1.60.2
 *   - a unique() that came to a column made no index on PostgreSQL, and one that went stayed on PostgreSQL and MySQL;
 *   - a unique() column could not be dropped on SQLite, and down() could not add it again;
 *   - add-migration saw no default() that came or went, and alterColumn() left the old one on PostgreSQL.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engines } from './tables.js';
import { anew, change, item, start } from './generatedChanges.js';

const CODE = (more = '', type = 'string(20)') => `code(db){db.${type}.nullable()${more};}`;
const BOSS = (more = '') => `Boss(db){db.belongsTo('GhItem', 'boss_id').nullable()${more};}`;

/** Each case: the class before and after, and what holds in the database with each of them (generatedChanges.js). */
const CASES = {
    'a column becomes unique': {
        before: item(CODE()), after: item(CODE('.unique()')),
        was: { uniques: { code: 0 }, twice: { code: 'x' } }, is: { uniques: { code: 1 }, once: { code: 'x' } },
    },
    'a column is no longer unique': {
        before: item(CODE('.unique()')), after: item(CODE()),
        was: { uniques: { code: 1 }, once: { code: 'x' } }, is: { uniques: { code: 0 }, twice: { code: 'x' } },
    },
    'a column becomes unique with another type and a default': {
        before: item(CODE('', 'integer()')), after: item(CODE(".unique().default('c')", 'string(30)')),
        was: { uniques: { code: 0 }, types: { code: 'integer' }, gives: { code: null }, twice: { code: 7 } },
        is: { uniques: { code: 1 }, types: { code: 'text' }, once: { code: '7' } },
    },
    'a column is no longer unique, gets another type and keeps its index': {
        before: item(CODE('.unique().index()', 'string(30)')), after: item(CODE('.index()', 'integer()')),
        was: { uniques: { code: 1 }, types: { code: 'text' }, once: { code: '7' }, indexes: ['idx_ghitem_code(code)'] },
        is: { uniques: { code: 0 }, types: { code: 'integer' }, twice: { code: 7 }, indexes: ['idx_ghitem_code(code)'] },
    },
    'a relation becomes unique': {
        before: item(BOSS()), after: item(BOSS('.unique()')),
        was: { uniques: { boss_id: 0 }, twice: { boss_id: 1 }, refuses: [{ boss_id: 99 }] }, is: { uniques: { boss_id: 1 }, once: { boss_id: 1 }, refuses: [{ boss_id: 99 }] },
    },
    'a relation is no longer unique': {
        before: item(BOSS('.unique()')), after: item(BOSS()),
        was: { uniques: { boss_id: 1 }, once: { boss_id: 1 }, refuses: [{ boss_id: 99 }] }, is: { uniques: { boss_id: 0 }, twice: { boss_id: 1 }, refuses: [{ boss_id: 99 }] },
    },
    'a unique column goes': {
        before: item(`${CODE('.unique()')} other(db){db.integer().nullable().unique();}`), after: item('other(db){db.integer().nullable().unique();}'),
        was: { columns: ['code', 'id', 'n', 'other', 'title'], uniques: { code: 1, other: 1 }, once: { code: 'x' } },
        is: { columns: ['id', 'n', 'other', 'title'], uniques: { code: 0, other: 1 }, once: { other: 1 } },
    },
    'a unique relation goes': {
        before: item(BOSS('.unique()')), after: item(''),
        was: { columns: ['boss_id', 'id', 'n', 'title'], uniques: { boss_id: 1 }, once: { boss_id: 1 }, refuses: [{ boss_id: 99 }] }, is: { columns: ['id', 'n', 'title'], uniques: { boss_id: 0 } },
    },
    'a computed value changes, and its column stays unique': {
        before: item("twice(db){db.integer().nullable().unique().computed('n * 2');}"), after: item("twice(db){db.integer().nullable().unique().computed('n * 3');}"),
        was: { uniques: { twice: 1 }, has: { twice: 10 }, once: { n: 6 } }, is: { uniques: { twice: 1 }, has: { twice: 15 }, once: { n: 6 } },
    },
    'defaults come': {
        before: item(`${CODE()} blank(db){db.string(9).nullable();} amount(db){db.integer().nullable();} open(db){db.boolean().nullable();} word(db){db.string(9).nullable();}`),
        after: item(`${CODE(`.default("it's")`)} blank(db){db.string(9).nullable().default('');} amount(db){db.integer().nullable().default(0);} open(db){db.boolean().nullable().default(false);} word(db){db.string(9).nullable().defaultSql("upper('y')");}`),
        was: { gives: { code: null, blank: null, amount: null, open: null, word: null } }, is: { gives: { code: "it's", blank: '', amount: 0, open: 0, word: 'Y' } },
    },
    'defaults go': {
        before: item(`${CODE(`.default("it's")`)} amount(db){db.integer().nullable().default(0);} open(db){db.boolean().nullable().default(false);} word(db){db.string(9).nullable().defaultSql("upper('y')");}`),
        after: item(`${CODE()} amount(db){db.integer().nullable();} open(db){db.boolean().nullable();} word(db){db.string(9).nullable();}`),
        was: { gives: { code: "it's", amount: 0, open: 0, word: 'Y' } }, is: { gives: { code: null, amount: null, open: null, word: null } },
    },
    'a default goes with the type of its column, and one becomes an expression': {
        before: item(`amount(db){db.integer().nullable().default(9);} ${CODE(".default('x')")}`), after: item(`amount(db){db.string(10).nullable();} ${CODE(`.defaultSql("upper('y')")`)}`),
        was: { types: { amount: 'integer' }, gives: { amount: 9, code: 'x' } }, is: { types: { amount: 'text' }, gives: { amount: null, code: 'Y' } },
    },
};

describe('generated migrations that change what is unique or a default', { concurrency: true }, () => { for (const eng of engines('generated-migrations-unique')) {
    describe(eng.name, { ...eng.opts, concurrency: 1 }, () => {
        for (const [name, spec] of Object.entries(CASES)) test(name, (t) => change(t, eng, spec));

        test('a column with a value twice cannot become unique, and nothing is lost', async (t) => {
            const p = await start(t, eng, item(CODE()));
            await p.migrations(item(CODE('.unique()')));
            await p.run(['update-database', 'rowContext']);
            p.write(item(CODE('', 'string(30)')));
            await p.run(['add-migration', 'Two', 'rowContext']);
            await p.run(['update-database', 'rowContext']);
            for (const code of ['x', 'x', 'y', 'y', 'z']) await p.insert({ title: code, code });
            const rows = await p.rows(), types = await p.types();
            const refused = /GhItem\.code cannot be unique: 2 values of it are in more than one row/;
            assert.match(await p.run(['update-database-down', 'rowContext'], { fails: true }), refused, 'down()');
            p.write(item(CODE('.unique()', 'string(30)')));
            await p.run(['add-migration', 'Three', 'rowContext']);
            assert.match(await p.run(['update-database', 'rowContext'], { fails: true }), refused, 'up()');
            await assert.rejects(p.script('three.sql'), /unique|duplicate/i, 'the script');
            assert.deepEqual([await p.rows(), await p.types(), await p.uniques('code')], [rows, types, 0]);
            assert.equal((await p.applied()).length, 2);
            // The sqlite3 shell goes on after an error, and notes the migration as applied.
            if (eng.name === 'sqlite') for (const statement of fs.readFileSync(path.join(p.dir, 'three.sql'), 'utf8').split(/;\n/)) { try { await p.db.execute(statement); } catch { /* it has said so */ } }
            assert.deepEqual(await p.rows(), rows);
        });

        test('a new database, when a column becomes unique, gets a default, loses both and gets them again', async (t) => {
            const steps = [CODE(), CODE('.unique()'), CODE(".unique().default('x')", 'string(30)'), CODE('', 'string(40)'), CODE(".unique().default('y')", 'string(40)')].map(fields => item(fields));
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            const more = async () => { await p.insert({ title: 'new' }); const [{ code }] = await p.rows(); await p.remove('new'); return [await p.uniques('code'), code]; };
            await anew(p, [['code', 'id', 'n', 'title'], [], 1, 'y'], more);
        });

        test('a new database, when a column that was unique and had a default goes', async (t) => {
            const steps = [CODE(), CODE('.unique()'), CODE(".unique().default('x')"), CODE(".default('x')"), CODE('.unique()'), ''].map(fields => item(fields));
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            await anew(p, [['id', 'n', 'title'], []]);
        });

        test('a new database has the default of the class, also when no migration knows of it', async (t) => {
            const steps = [item(CODE()), item(CODE('', 'string(30)'))];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            p.write(item(CODE(".default('x')", 'string(30)')));
            await p.run(['update-database', 'rowContext']);
            await p.insert({ title: 'new' });
            assert.equal((await p.rows())[0].code, 'x');
        });

        test('another type says nothing of unique(), and an index made by hand stays', async (t) => {
            const steps = [item(CODE()), item(CODE('', 'string(30)')), item(CODE('.unique()', 'string(30)')), item(CODE('.unique()', 'string(40)')), item(CODE('', 'string(40)'))];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            const says = p.files().map(file => /async up[\s\S]*?alterColumn\((\{.*?\})\);/.exec(fs.readFileSync(path.join(p.folder, file), 'utf8'))).map(call => call && JSON.parse(call[1]).unique);
            assert.deepEqual(says, [null, undefined, true, undefined, false]);
            p.edit(1, s => s.replace(/(async up[\s\S]*?)(\n {4}\}\n)/, `$1\n     await this.createIndex({ tableName: 'GhItem', columnName: 'code', indexName: 'ux_by_hand', unique: true });$2`)
                .replace(/(async down\(table\)\{\s*await this\.init\(table\);)/, `$1\n     await this.dropIndex({ tableName: 'GhItem', indexName: 'ux_by_hand' });`));
            await anew(p, [['code', 'id', 'n', 'title'], ['ux_by_hand(code) unique'], true], async () => [await p.uniques('code')].map(count => count === 1));
        });
    });
} });

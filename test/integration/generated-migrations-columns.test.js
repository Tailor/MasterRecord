/**
 * Generated migrations that add, change or drop a column, there and back.
 *
 * Until 1.60.1
 *   - on SQLite a column that got another type took every index and trigger of its table along,
 *     without a word, and the tables that point at it could not be written any more: their
 *     foreign key named the table that the rebuild had dropped;
 *   - defaultSql(), check() and computed() of a column that a migration adds were lost, on every engine;
 *   - on MySQL a computed() column that got another type became an ordinary one, and a defaultSql() went;
 *   - a new database could not be made when one migration adds an index to a column and a later
 *     one drops that column: the table comes without it.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engines } from './tables.js';
import { project } from './migrationProject.js';

const named = async (db, table) => (await db.database.listIndexes(table)).map(i => `${i.name}(${i.columns})${i.unique ? ' unique' : ''}`).filter(i => /^(idx|ux)_/.test(i)).sort();
const statementsOf = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim() && !l.startsWith('--')).join('\n').split(/;\s*\n/).map(s => s.trim().replace(/;$/, '')).filter(Boolean);

/** The rules a table has: how many CHECKs. */
async function checks(eng, db, table) {
    if (eng.name === 'sqlite') return ((await db.query(`SELECT sql FROM sqlite_schema WHERE name = '${table}'`))[0].sql.match(/\bCHECK\b/g) || []).length;
    const [{ n }] = await db.query(eng.name === 'mysql'
        ? `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}' AND CONSTRAINT_TYPE = 'CHECK'`
        : `SELECT COUNT(*) AS n FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid WHERE c.contype = 'c' AND t.relname = '${table}'`);
    return Number(n);
}

const book = (fields, indexes = []) => ({
    GcBook: `class GcBook {
    static compositeIndexes = ${JSON.stringify(indexes)};
    id(db){db.integer().primary().auto();} title(db){db.string(40).nullable();} n(db){db.integer().nullable();}
    ${fields}
}`,
    GcNote: `class GcNote { id(db){db.integer().primary().auto();} Book(db){db.belongsTo('GcBook','book_id');} }`,
});

const MADE = `made(db){db.datetime().defaultSql('CURRENT_TIMESTAMP');}`;
const AMOUNT = `amount(db){db.integer().default(3).check('amount > 0','ck_gc_amount');}`;
const TWICE = `twice(db){db.integer().nullable().computed('n * 2');}`;
const INDEXES = ['idx_gcbook_code(code)', 'ux_gc_title(title,code) unique'];
const CODE = `code(db){db.string(20).nullable().index();}`;
const UNIQUE = [{ columns: ['title', 'code'], unique: true, name: 'ux_gc_title' }];

/** What the database does by itself with a row that names only `title` and `n`, or null for a column that is not there. */
const OWN = { made: true, amount: 3, twice: 10 };
const NONE = { made: null, amount: null, twice: null };

/**
 * Each case: the models of the first migration and those of the second, and before and after it
 * the indexes, the number of rules and what the database fills in.
 */
const CASES = {
    'a column gets another type, and the indexes stay': {
        before: book(`${CODE} kind(db){db.integer().nullable();}`, UNIQUE), after: book(`${CODE} kind(db){db.string(20).nullable();}`, UNIQUE),
        was: { indexes: INDEXES, checks: 0, own: NONE },
        is: { indexes: INDEXES, checks: 0, own: NONE },
    },
    'columns with a default expression, a rule and a computed value come': {
        before: book(CODE), after: book(`${CODE} ${MADE} ${AMOUNT} ${TWICE}`),
        was: { indexes: [INDEXES[0]], checks: 0, own: NONE },
        is: { indexes: [INDEXES[0]], checks: 1, own: OWN },
    },
    'they go': {
        before: book(`${CODE} ${MADE} ${AMOUNT} ${TWICE}`), after: book(CODE),
        was: { indexes: [INDEXES[0]], checks: 1, own: OWN },
        is: { indexes: [INDEXES[0]], checks: 0, own: NONE },
    },
    'a computed column comes and goes with the column it needs, whatever comes first in the class': {
        before: book(''), after: book(`more(db){db.integer().nullable().computed('base + 1');} base(db){db.integer().default(1);} most(db){db.integer().nullable().computed('base + 2');}`),
        was: { indexes: [], checks: 0, own: NONE },
        is: { indexes: [], checks: 0, own: NONE, more: 2, most: 3 },
    },
    'they get another type': {
        before: book(`${MADE} ${AMOUNT} ${TWICE}`),
        after: book(`${MADE.replace('datetime()', 'string(60)')} ${AMOUNT.replace('integer()', 'bigint()')} ${TWICE.replace('integer()', 'bigint()')}`),
        was: { indexes: [], checks: 1, own: OWN },
        is: { indexes: [], checks: 1, own: OWN },
    },
};

const number = (v) => (v === null || v === undefined ? null : Number(v));

describe('a generated migration that changes a column', { concurrency: true }, () => { for (const eng of engines('generated-migrations-columns')) {
    describe(eng.name, { ...eng.opts, concurrency: 1 }, () => {
        const q = eng.quote;
        /** Two rows: one that was there all along, and one that is written now. The book of the first has a note. */
        async function look(p, want, when) {
            const { db } = p;
            assert.deepEqual(await named(db, 'GcBook'), want.indexes, `${when}: the indexes`);
            assert.equal(await checks(eng, db, 'GcBook'), want.checks, `${when}: the rules`);
            await db.execute(`INSERT INTO ${q('GcBook')} (${q('title')}, ${q('n')}) VALUES ('new', 5)`);
            await db.execute(`INSERT INTO ${q('GcNote')} (${q('book_id')}) VALUES (1)`);
            const rows = await db.query(`SELECT * FROM ${q('GcBook')} ORDER BY ${q('id')}`);
            assert.deepEqual(rows.map(r => [r.title, r.n]), [['old', 5], ['new', 5]], `${when}: the rows`);
            for (const row of rows) {
                assert.deepEqual({ made: row.made === undefined ? null : /^\d{4}-\d\d-\d\d/.test(row.made), amount: number(row.amount), twice: number(row.twice) }, want.own, `${when}: what the database fills in for '${row.title}'`);
                for (const name of ['more', 'most']) assert.equal(number(row[name]), want[name] ?? null, `${when}: ${name}`);
            }
            if (want.own.amount) await assert.rejects(db.execute(`INSERT INTO ${q('GcBook')} (${q('amount')}) VALUES (-1)`), /check/i, `${when}: a value that the rule refuses`);
            if (want.own.twice) await db.execute(`UPDATE ${q('GcBook')} SET ${q('n')} = 6 WHERE ${q('title')} = 'new'`);
            if (want.own.twice) assert.equal(number((await db.query(`SELECT ${q('twice')} FROM ${q('GcBook')} WHERE ${q('title')} = 'new'`))[0].twice), 12, `${when}: computed again`);
            await db.execute(`DELETE FROM ${q('GcBook')} WHERE ${q('title')} = 'new'`);
        }

        for (const [name, { before, after, was, is }] of Object.entries(CASES)) test(name, async (t) => {
            const p = await project(t, eng, ['GcNote', 'GcBook'], before);
            await p.run(['enable-migrations', 'rowContext']);
            await p.run(['add-migration', 'One', 'rowContext']);
            await p.run(['update-database', 'rowContext']);
            await p.db.execute(`INSERT INTO ${q('GcBook')} (${q('title')}, ${q('n')}) VALUES ('old', 5)`);
            await look(p, was, 'the first migration');

            p.write(after);
            await p.run(['add-migration', 'Two', 'rowContext']);
            const file = path.join(p.dir, 'two.sql');
            await p.run(['script', 'rowContext', '-o', file]);
            for (const statement of statementsOf(file)) await p.db.execute(statement);
            await look(p, is, 'the script');
            await p.run(['update-database-down', 'rowContext']);
            await look(p, was, 'down()');
            await p.run(['update-database', 'rowContext']);
            await look(p, is, 'up()');

            for (const table of ['GcNote', 'GcBook', '_masterrecord_migrations']) await p.db.execute(`DROP TABLE ${q(table)}`);
            await p.run(['update-database', 'rowContext']);
            await p.db.execute(`INSERT INTO ${q('GcBook')} (${q('title')}, ${q('n')}) VALUES ('old', 5)`);
            await look(p, is, 'a new database');
        });

        test('a new database, when a later migration drops a column that an earlier one indexed', async (t) => {
            const p = await project(t, eng, ['GcNote', 'GcBook'], book(CODE.replace('.index()', '')));
            await p.run(['enable-migrations', 'rowContext']);
            await p.run(['add-migration', 'One', 'rowContext']);
            // Also an index that has the column in its condition only, where the engine knows those.
            const partial = eng.name === 'mysql' ? [] : [{ columns: ['title', 'n'], name: 'ux_gc_part', unique: true, where: { column: 'code', isNull: false } }];
            const indexes = [...INDEXES, ...partial.map(() => 'ux_gc_part(title,n) unique')].sort();
            p.write(book(CODE, [...UNIQUE, ...partial]));
            await p.run(['add-migration', 'Two', 'rowContext']);
            p.write(book(''));
            await p.run(['add-migration', 'Three', 'rowContext']);

            // The script for a new database, and then the command on one.
            const file = path.join(p.dir, 'all.sql');
            await p.run(['script', 'rowContext', '-o', file]);
            for (const statement of statementsOf(file)) await p.db.execute(statement);
            assert.deepEqual([await p.columns('GcBook'), await named(p.db, 'GcBook')], [['id', 'n', 'title'], []], 'the script');
            for (const table of ['GcNote', 'GcBook', '_masterrecord_migrations']) await p.db.execute(`DROP TABLE ${q(table)}`);
            await p.run(['update-database', 'rowContext']);
            assert.deepEqual([await p.columns('GcBook'), await named(p.db, 'GcBook')], [['id', 'n', 'title'], []], 'a new database');

            // Back to before the last one: the column and all its indexes are there again.
            await p.run(['update-database-down', 'rowContext']);
            assert.deepEqual([await p.columns('GcBook'), await named(p.db, 'GcBook')], [['code', 'id', 'n', 'title'], indexes], 'down()');
            await p.run(['update-database', 'rowContext']);
            assert.deepEqual([await p.columns('GcBook'), await named(p.db, 'GcBook')], [['id', 'n', 'title'], []], 'up()');
        });

        test('an index with a wrong column name is still an error', async (t) => {
            const p = await project(t, eng, ['GcNote', 'GcBook'], book(CODE));
            await p.run(['enable-migrations', 'rowContext']);
            await p.run(['add-migration', 'One', 'rowContext']);
            p.write(book(''));
            await p.run(['add-migration', 'Two', 'rowContext']);
            const first = path.join(p.folder, p.files()[0]);
            const source = fs.readFileSync(first, 'utf8');
            for (const spec of [`{ tableName: 'GcBook', columnName: 'cod', indexName: 'idx_wrong' }`, `{ tableName: 'GcNote', columnName: 'code', indexName: 'idx_wrong' }`]) {
                fs.writeFileSync(first, source.replace(/(await this\.createTable\(table\.GcNote\);)/, `$1 await this.createIndex(${spec});`));
                assert.match(fs.readFileSync(first, 'utf8'), /idx_wrong/);
                assert.match(await p.run(['update-database', 'rowContext'], { fails: true }), /cod/);
                for (const table of ['GcNote', 'GcBook', '_masterrecord_migrations']) await p.db.execute(`DROP TABLE IF EXISTS ${q(table)}`);
            }
        });
    });
} });

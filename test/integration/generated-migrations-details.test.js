/**
 * Generated migrations for what is said of a column, an index or a relation beside its type.
 *
 * Until 1.61.0 add-migration saw none of these, and the database stayed as it was:
 *   - another length of a string();
 *   - a composite index with other columns, another order, unique() or `where` under the same name;
 *   - a class that is no longer in the context: now it says so, and leaves the table.
 * And down() made a partial index again without its `where`, so over all rows.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engines } from './tables.js';
import { anew, change, item, start } from './generatedChanges.js';

const CODE = (size, more = '') => `code(db){db.string(${size}).nullable()${more};}`;
const index = (more) => [{ columns: ['title', 'n'], name: 'ux_gh_one', ...more }];
const one = (rest) => [`ux_gh_one(${rest})`];

/** Each case: the class before and after, and what holds in the database with each of them (generatedChanges.js). `partial`: not on MySQL. */
const CASES = {
    'a text may be longer': {
        before: item(CODE(20, '.index()')), after: item(CODE(120, '.index()')),
        was: { lengths: { code: 20 }, indexes: ['idx_ghitem_code(code)'] }, is: { lengths: { code: 120 }, takes: [{ code: 'x'.repeat(120) }], indexes: ['idx_ghitem_code(code)'] },
    },
    'a text may be shorter, and is unique': {
        before: item(CODE(120, '.unique()')), after: item(CODE(20, '.unique()')),
        was: { lengths: { code: 120 }, uniques: { code: 1 } }, is: { lengths: { code: 20 }, uniques: { code: 1 }, once: { code: 'x' } },
    },
    'an index gets another column': {
        before: item(CODE(20), index()), after: item(CODE(20), index({ columns: ['title', 'code'] })),
        was: { indexes: one('title,n') }, is: { indexes: one('title,code') },
    },
    'an index gets its columns in another order': {
        before: item('', index()), after: item('', index({ columns: ['n', 'title'] })),
        was: { indexes: one('title,n') }, is: { indexes: one('n,title') },
    },
    'an index becomes unique': {
        before: item('', index()), after: item('', index({ unique: true })),
        was: { indexes: one('title,n'), twice: { n: 1 } }, is: { indexes: ['ux_gh_one(title,n) unique'], once: { title: 'new', n: 1 } },
    },
    'a unique index holds for some rows only': {
        partial: true, before: item('', index({ unique: true })), after: item('', index({ unique: true, where: 'n > 5' })),
        was: { once: { title: 'new', n: 1 } }, is: { once: { title: 'new', n: 6 }, twice: { n: 1 } },
    },
    'a unique index for some rows holds for others': {
        partial: true, before: item('', index({ unique: true, where: 'n > 5' })), after: item('', index({ unique: true, where: 'n > 9' })),
        was: { once: { title: 'new', n: 6 }, twice: { n: 1 } }, is: { once: { title: 'new', n: 10 }, twice: { n: 6 } },
    },
    'a unique index for some rows goes': {
        partial: true, before: item('', index({ unique: true, where: 'n > 5' })), after: item(''),
        was: { once: { title: 'new', n: 6 }, twice: { n: 1 } }, is: { indexes: [], twice: { n: 6 } },
    },
    'a column goes that only the condition of an index names': {
        partial: true, before: item(CODE(20), index({ unique: true, where: 'code IS NOT NULL' })), after: item(''),
        was: { twice: { n: 1 }, once: { title: 'new', n: 1, code: 'x' } }, is: { columns: ['id', 'n', 'title'], indexes: [], twice: { n: 1 } },
    },
    'an index counts rows without a value as one': {
        before: item('', index({ unique: true })), after: item('', index({ columns: ['title', { column: 'n', ifNull: 0 }], unique: true })),
        was: { indexes: ['ux_gh_one(title,n) unique'], twice: { title: 'new' } }, is: { indexes: ['ux_gh_one(title) unique'], once: { title: 'new' } },
    },
    'an index has another expression under the same name': {
        before: item('twin(db){db.integer().nullable();}', index({ columns: ['title', { column: 'n', ifNull: { column: 'twin' } }], unique: true })),
        after: item('twin(db){db.integer().nullable();}', index({ columns: ['title', { column: 'n', ifNull: 0 }], unique: true })),
        was: { indexes: ['ux_gh_one(title) unique'], twice: { title: 'new' } }, is: { indexes: ['ux_gh_one(title) unique'], once: { title: 'new' } },
    },
    'a column goes that an expression of an index names': {
        before: item(CODE(20), index({ columns: ['n', { column: 'title', ifNull: { column: 'code' } }] })), after: item(''),
        was: { indexes: one('n') }, is: { columns: ['id', 'n', 'title'], indexes: [] },
    },
    'a computed value is no longer stored': {
        before: item("twice(db){db.integer().nullable().computed('n * 2');}"), after: item("twice(db){db.integer().nullable().computed('n * 2', { stored: false });}"),
        was: { has: { twice: 10 } }, is: { has: { twice: 10 } },
    },
    'a computed value that is not stored becomes a column of its own, with its index': {
        before: item("twice(db){db.integer().nullable().computed('n * 2', { stored: false });}"), after: item('twice(db){db.integer().nullable().default(10).index();}'),
        was: { has: { twice: 10 } }, is: { has: { twice: 10 }, indexes: ['idx_ghitem_twice(twice)'], takes: [{ twice: 1 }] },
    },
};

describe('generated migrations that change a detail', { concurrency: true }, () => { for (const eng of engines('generated-migrations-details')) {
    describe(eng.name, { ...eng.opts, concurrency: 1 }, () => {
        for (const [name, { partial, ...spec }] of Object.entries(CASES)) if (!partial || eng.name !== 'mysql') test(name, (t) => change(t, eng, spec));

        // MySQL has no index over a text(), and none over a json(): a new database has the type of today from the start.
        test('a new database, when a column has an index in between', async (t) => {
            const steps = [item(CODE(20)), item(CODE(20, '.index()'), index({ columns: ['n', 'code'] })), item('code(db){db.text().nullable();}'), item(CODE(30)), item('code(db){db.text().nullable();}')];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            await anew(p, [['code', 'id', 'n', 'title'], []]);
        });

        test('a new database, when a column with a rule goes and another one of that name comes', async (t) => {
            const steps = [item(''), item("code(db){db.integer().nullable().check('code > 0');}"), item(''), item('code(db){db.uuid().nullable();}')];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            await anew(p, [['code', 'id', 'n', 'title'], []]);
            await p.insert({ title: 'new', n: 1, code: '11111111-1111-4111-8111-111111111111' });
        });

        test('a new database, when an index comes after the column has been a longer text', async (t) => {
            const steps = [item(CODE(20)), item('code(db){db.text().nullable();}'), item(CODE(30)), item(CODE(30, '.index()'))];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            await anew(p, [['code', 'id', 'n', 'title'], ['idx_ghitem_code(code)']]);
        });

        test('a class that is gone leaves its table, and the migration says how to drop it', async (t) => {
            const { GhItem, GhNote } = item('');
            const p = await start(t, eng, { GhItem, GhNote });
            await p.migrations({ GhItem, GhNote });
            await p.run(['update-database', 'rowContext']);
            await p.insert({ title: 'old', n: 5 });
            await p.db.execute(`INSERT INTO ${eng.quote('GhNote')} (${eng.quote('item_id')}) VALUES (1)`);
            p.write({ GhItem });
            assert.match(await p.run(['add-migration', 'Gone', 'rowContext']), /GhNote/);
            const file = path.join(p.folder, p.files()[1]);
            const source = fs.readFileSync(file, 'utf8');
            assert.match(source, /\/\/ +await this\.dropTable\(\{ __name: "GhNote" \}\);/);
            await p.run(['update-database', 'rowContext']);
            assert.equal((await p.db.query(`SELECT * FROM ${eng.quote('GhNote')}`)).length, 1);
            assert.match(await p.run(['add-migration', 'Again', 'rowContext']), /No changes detected/);
            // As the comment says it.
            await p.run(['update-database-down', 'rowContext']);
            fs.writeFileSync(file, source.replace(/(async up\(table\)\{\s*await this\.init\(table\);)/, "$1\n     await this.dropTable({ __name: 'GhNote' });"));
            await p.run(['update-database', 'rowContext']);
            assert.deepEqual(await p.db._SQLEngine.tableExists('GhNote'), false);
        });
    });
} });

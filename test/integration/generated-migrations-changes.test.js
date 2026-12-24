/**
 * Generated migrations that change what a column is, and new databases made from all of them.
 *
 * Until 1.60.2
 *   - a new database could not be made on MySQL and PostgreSQL when one migration gives a column
 *     another type and a later one drops it, nor on any engine when one renames it: createTable()
 *     makes the table as its class is today;
 *   - a check() that changed stayed as it was on every engine, and a computed() on SQLite and PostgreSQL;
 *   - on MySQL a unique() column got one more unique index each time its type changed;
 *   - on SQLite down() of a type change left the new type: the table was made from the class.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engines } from './tables.js';
import { anew, change, item, start } from './generatedChanges.js';

const RULE = (sql, name) => `amount(db){db.integer().default(9).check(${JSON.stringify(sql)}${name ? `, '${name}'` : ''});}`;
const KIND = (...of) => `kind(db){db.string(20).nullable().check("kind IN (${of.map(k => `'${k}'`)})");}`;
const TWICE = (sql, more = '') => `twice(db){db.integer().nullable().computed('${sql}')${more};}`;
const OVER = [{ columns: ['title', 'twice'], unique: true, name: 'ux_gh_twice' }, { columns: ['twice', 'n'], name: 'idx_gh_both' }];

/** Each case: the class before and after, and what holds in the database with each of them (generatedChanges.js). */
const CASES = {
    'a rule with a name changes': {
        before: item(RULE('amount > 0', 'ck_gh')), after: item(RULE('amount > 5', 'ck_gh')),
        was: { checks: 1, takes: [{ amount: 1 }], refuses: [{ amount: 0 }] },
        is: { checks: 1, takes: [{ amount: 6 }], refuses: [{ amount: 5 }] },
    },
    'a rule without a name changes, next to those of other columns': {
        before: item(`${RULE('amount > 0')} least(db){db.integer().default(2).check('least > 1');} ${KIND('a')}`),
        after: item(`${RULE('amount > -5 AND amount <> 3')} least(db){db.integer().default(2).check('least > 1');} ${KIND('a')}`),
        was: { checks: 3, takes: [{ amount: 3 }], refuses: [{ amount: -1 }, { least: 1 }, { kind: 'b' }] },
        is: { checks: 3, takes: [{ amount: -1 }], refuses: [{ amount: 3 }, { least: 1 }, { kind: 'b' }] },
    },
    'a rule that the engine writes in its own words changes': {
        before: item(KIND('a', 'b')), after: item(KIND('a', 'b', 'c')),
        was: { checks: 1, takes: [{ kind: 'b' }], refuses: [{ kind: 'c' }] },
        is: { checks: 1, takes: [{ kind: 'c' }], refuses: [{ kind: 'd' }] },
    },
    'a rule changes with the type of its column, and gets a name': {
        before: item("amount(db){db.integer().nullable().check('amount > 0');}"), after: item(`amount(db){db.string(10).nullable().check("amount <> 'no'", 'ck_gh');}`),
        was: { checks: 1, types: { amount: 'integer' }, takes: [{ amount: 1 }], refuses: [{ amount: 0 }] },
        is: { checks: 1, types: { amount: 'text' }, takes: [{ amount: 'yes' }], refuses: [{ amount: 'no' }] },
    },
    'a computed value changes, and what stands on it stays': {
        before: item(TWICE('n * 2', `.index().check('twice < 90', 'ck_gh')`), OVER), after: item(TWICE('n * 3', `.index().check('twice < 90', 'ck_gh')`), OVER),
        was: { checks: 1, has: { twice: 10 }, takes: [{ n: 31 }], refuses: [{ n: 45 }], indexes: ['idx_gh_both(twice,n)', 'idx_ghitem_twice(twice)', 'ux_gh_twice(title,twice) unique'] },
        is: { checks: 1, has: { twice: 15 }, takes: [{ n: 29 }], refuses: [{ n: 30 }], indexes: ['idx_gh_both(twice,n)', 'idx_ghitem_twice(twice)', 'ux_gh_twice(title,twice) unique'] },
    },
    'a computed value changes to a column that comes, from one that goes': {
        before: item(`one(db){db.integer().default(1);} ${TWICE('one * 2', '.unique()')}`), after: item(`two(db){db.integer().default(2);} ${TWICE('two * 2', '.unique()')}`),
        was: { has: { twice: 2 }, uniques: { twice: 1 }, refuses: [{ title: 'again' }] },
        is: { has: { twice: 4 }, uniques: { twice: 1 }, refuses: [{ title: 'again' }] },
    },
    'a unique column gets another length': {
        before: item('code(db){db.string(20).nullable().unique();}'), after: item('code(db){db.string(30).nullable().unique();}'),
        was: { uniques: { code: 1 }, takes: [{ code: 'x' }] },
        is: { uniques: { code: 1 }, takes: [{ code: 'x' }] },
    },
    'a column gets another type, and its rule goes': {
        before: item("amount(db){db.integer().nullable().check('amount > 0');}"), after: item('amount(db){db.string(10).nullable();}'),
        was: { checks: 1, types: { amount: 'integer' }, takes: [{ amount: 1 }], refuses: [{ amount: 0 }] },
        is: { checks: 0, types: { amount: 'text' }, takes: [{ amount: 'any' }] },
    },
    'a rule and a computed value come to columns that are there': {
        before: item('amount(db){db.integer().default(9);} twice(db){db.integer().nullable();}'), after: item(`${RULE('amount > 5')} ${TWICE('n * 2')}`),
        was: { checks: 0, takes: [{ amount: 0, twice: 1 }] },
        is: { checks: 1, has: { twice: 10 }, takes: [{ amount: 6 }], refuses: [{ amount: 5 }] },
    },
};

describe('generated migrations that change a column', { concurrency: true }, () => { for (const eng of engines('generated-migrations-changes')) {
    describe(eng.name, { ...eng.opts, concurrency: 1 }, () => {
        for (const [name, spec] of Object.entries(CASES)) test(name, (t) => change(t, eng, spec));

        test('down() goes back one migration at a time', async (t) => {
            const steps = [item('a(db){db.integer().nullable();} b(db){db.integer().nullable();}'), item('a(db){db.string(9).nullable();} b(db){db.integer().nullable();}'), item('a(db){db.string(9).nullable();} b(db){db.string(9).nullable();}')];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            const types = async () => { const { a, b } = await p.types(); return [a, b]; };
            const values = async () => { const [{ a, b }] = await p.rows(); return [a, b]; };
            await p.run(['update-database', 'rowContext']);
            await p.insert({ a: '7', b: '8' });
            await p.run(['update-database-down', 'rowContext']);
            assert.deepEqual([await types(), await values()], [['text', 'integer'], ['7', 8]]);
            await p.run(['update-database-down', 'rowContext']);
            assert.deepEqual([await types(), await values()], [['integer', 'integer'], [7, 8]]);
            await p.run(['update-database', 'rowContext']);
            assert.deepEqual([await types(), await values()], [['text', 'text'], ['7', '8']]);
        });

        test('a new database, when a column gets another type and a later migration drops it', async (t) => {
            const steps = [item('b(db){db.integer().nullable();}'), item(`b(db){db.string(20).nullable();} ${TWICE('n * 2')}`), item(`b(db){db.text().nullable();} ${TWICE('n * 3')}`), item('')];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            await anew(p, [['id', 'n', 'title'], []]);
        });

        test('a new database, when rules and computed values use a column that a later migration drops', async (t) => {
            const steps = [
                item(`amount(db){db.integer().default(9);} ${TWICE('n * 2')}`),
                item(`base(db){db.integer().default(1);} amount(db){db.integer().default(8);} ${TWICE('base * 2')} thrice(db){db.integer().nullable().computed('base * 3');}`),
                item(`amount(db){db.integer().default(9);} ${TWICE('n * 4')}`),
            ];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            // A rule by hand, over two columns.
            p.edit(1, s => s.replace(/(async up[\s\S]*?)(\n {4}\}\n)/, `$1\n     await this.addCheck({ tableName: 'GhItem', name: 'amount', check: 'amount > base', checkName: 'ck_two' });$2`));
            p.edit(2, s => s.replace(/(async up\(table\)\{\s*await this\.init\(table\);)/, `$1\n     await this.dropCheck({ tableName: 'GhItem', checkName: 'ck_two' });`));
            await p.script('all.sql');
            await p.insert({ title: 'old', n: 5 });
            assert.equal(Number((await p.rows())[0].twice), 20, 'the script');
            await p.empty();
            await p.run(['update-database', 'rowContext']);
            await p.insert({ title: 'old', n: 5 });
            assert.deepEqual([await p.columns('GhItem'), Number((await p.rows())[0].twice), await p.checks()], [['amount', 'id', 'n', 'title', 'twice'], 20, 0]);
        });

        test('a new database, when a rule comes in one migration and changes in later ones', async (t) => {
            const both = (amount, most) => item(`amount(db){db.integer().default(9)${amount};} most(db){db.integer().default(9)${most};}`);
            const steps = [both('', ''), ...[[0, 50], [5, 60], [7, 70]].map(([low, high]) => both(`.check('amount > ${low}', 'ck_gh')`, `.check('most < ${high}')`))];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            assert.equal(p.files().length, 4, 'each step has a migration');
            const look = async (when) => {
                assert.equal(await p.checks(), 2, when);
                await p.insert({ title: 'new', amount: 8, most: 69 });
                await assert.rejects(p.insert({ title: 'low', amount: 7 }), /check/i, when);
                await assert.rejects(p.insert({ title: 'high', most: 70 }), /check/i, when);
                await p.remove('new');
            };
            await p.script('all.sql');
            await look('the script');
            await p.empty();
            await p.run(['update-database', 'rowContext']);
            await look('a new database');
            for (let i = 0; i < 3; i++) await p.run(['update-database-down', 'rowContext']);
            assert.equal(await p.checks(), 0);
            await p.run(['update-database', 'rowContext']);
            await look('down and up again');
        });

        /** Instead of dropping one column and adding the other, as the comment in the migration says. */
        const rename = (source) => source
            .replace(/\n\s*await this\.(?:dropColumn|addColumn)\(\{"tableName":"GhItem","name":"(?:nick|label)".*/g, '')
            .replace(/\/\/ {3}(await this\.renameColumn\()/g, '\n     $1');

        test('a new database, when a column comes, gets another type and an index, and then another name', async (t) => {
            const steps = [item(''), item('nick(db){db.string(20).nullable();}'), item('nick(db){db.string(30).nullable().index();}'), item('label(db){db.string(30).nullable();}'), item('label(db){db.string(40).nullable();}')];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            // An index that no class has: it has to be there in a new database too, over the column as it is called by then.
            p.edit(2, s => s.replace(/(async up[\s\S]*?)(\n {4}\}\n)/, `$1\n     await this.createCompositeIndex({ tableName: 'GhItem', columns: ['n', 'nick'], indexName: 'idx_by_hand' });
     await this.addCheck({ tableName: 'GhItem', name: 'nick', check: "nick <> 'no'", checkName: 'ck_by_hand' });$2`)
                .replace(/(async down\(table\)\{\s*await this\.init\(table\);)/, `$1\n     await this.dropCompositeIndex({ tableName: 'GhItem', indexName: 'idx_by_hand' });`));
            p.edit(3, s => rename(s).replace(/(async up\(table\)\{\s*await this\.init\(table\);)/, `$1\n     await this.dropCheck({ tableName: 'GhItem', checkName: 'ck_by_hand' });`));
            await anew(p, [['id', 'label', 'n', 'title'], ['idx_by_hand(n,label)']]);

            // The values go along on a database that has them.
            await p.insert({ title: 'old', label: 'kept' });
            for (const command of ['update-database-down', 'update-database-down', 'update-database']) await p.run([command, 'rowContext']);
            assert.deepEqual((await p.rows()).map(r => r.label), ['kept']);
        });

        test('a new database, when a column gets another name and a later migration drops it', async (t) => {
            const steps = [item('nick(db){db.string(20).nullable();}'), item('label(db){db.string(20).nullable();}'), item('')];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            p.edit(1, rename);
            await anew(p, [['id', 'n', 'title'], []]);
        });

        test('a wrong column name is still an error', async (t) => {
            const steps = [item('nick(db){db.string(20).nullable();}'), item('')];
            const p = await start(t, eng, steps[0]);
            await p.migrations(...steps);
            const file = path.join(p.folder, p.files()[0]);
            const source = fs.readFileSync(file, 'utf8');
            for (const call of [
                `alterColumn({ tableName: 'GhItem', name: 'nic', type: 'text', nullable: true })`,
                `alterColumn({ tableName: 'GhNote', name: 'nick', type: 'text', nullable: true })`,
                `renameColumn({ tableName: 'GhItem', name: 'nic', newName: 'label' })`,
                `renameColumn({ tableName: 'GhNote', name: 'nick', newName: 'label' })`,
                `addCheck({ tableName: 'GhItem', name: 'n', check: 'nic > 0' })`,
            ]) {
                fs.writeFileSync(file, source.replace(/(await this\.createTable\(table\.GhNote\);)/, `$1 await this.${call};`));
                assert.match(fs.readFileSync(file, 'utf8'), /'nic'|'nick'|nic >/);
                assert.match(await p.run(['update-database', 'rowContext'], { fails: true }), /nic/, call);
                await p.empty();
            }
        });
    });
} });

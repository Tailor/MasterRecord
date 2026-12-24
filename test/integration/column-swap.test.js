/**
 * A column that takes the name of another one, over several migrations: the new one comes, gets the
 * values, the old one goes, and the new one gets its name.
 *
 * In a new database createTable() makes a table as its class is today, so the name at the end is there
 * from the start. The new column must not be taken for that one: it has to come, on a database with rows
 * above all, and be there for the SQL in between.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { context, engines } from './tables.js';
import { runner, runScript } from './migrationRunner.js';
import { columnChanges, otherWords } from '../../Migrations/columnChanges.js';

const TABLES = ['CsItem', '_masterrecord_migrations', '_masterrecord_migrations_run'];
const table = (columns) => ({
    __name: 'CsItem', id: { name: 'id', type: 'integer', primary: true, auto: true, nullable: false }, title: { name: 'title', type: 'string', nullable: true },
    ...Object.fromEntries(Object.entries(columns).map(([name, type]) => [name, { name, nullable: true, ...(typeof type === 'string' ? { type } : type) }])),
});

/**
 * `old` and `today`: the columns of the class when the first migration was made, and now. `steps`: the up() of
 * the migrations after that. `row`: what { title: 'a', amount: 5 } is after them, without id and title.
 * `added`: a migration puts such a row in as well, so a new database has it too.
 */
const cases = (q) => {
    const copy = `UPDATE ${q('CsItem')} SET ${q('amount_new')} = ${q('amount')}`;
    const amount = { old: { amount: 'integer' }, today: { amount: 'string' }, row: { amount: '5' } };
    return {
        'a step in each migration': { ...amount, steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); },
            async function up() { await this.context.execute(copy); },
            async function up() { await this.dropColumn({ tableName: 'CsItem', name: 'amount' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'the values are not copied': { ...amount, row: { amount: null }, steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); },
            async function up() { await this.dropColumn({ tableName: 'CsItem', name: 'amount' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'all but the name in one migration': { ...amount, steps: [
            async function up() {
                await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true });
                await this.context.execute(copy);
                await this.dropColumn({ tableName: 'CsItem', name: 'amount' });
            },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'all in one migration': { ...amount, steps: [
            async function up() {
                await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true });
                await this.context.execute(copy);
                await this.dropColumn({ tableName: 'CsItem', name: 'amount' });
                await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' });
            },
        ] },
        'the old one goes by a name from a variable': { ...amount, steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); await this.context.execute(copy); },
            async function up() { for (const name of [['am', 'ount'].join('')]) await this.dropColumn({ tableName: 'CsItem', name }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'the old one goes by SQL': { ...amount, row: { amount: null }, steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); },
            async function up() { await this.context.execute(`ALTER TABLE ${q('CsItem')} DROP COLUMN ${q('amount')}`); await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'the old one stays under another name': { old: { amount: 'integer' }, today: { amount: 'string', amount_old: 'integer' }, row: { amount: '5', amount_old: 5 }, steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); await this.context.execute(copy); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount', newName: 'amount_old' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'the old one stays under another name, and a migration put the row in': { old: { amount: 'integer' }, today: { amount: 'string', amount_old: 'integer' }, row: { amount: '5', amount_old: 5 }, added: true, steps: [
            async function up() { await this.context.execute(`INSERT INTO ${q('CsItem')} (title, amount) VALUES ('a', 5)`); },
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); await this.context.execute(copy); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount', newName: 'amount_old' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'the new one gets the index that the class has by now': { ...amount, today: { amount: { type: 'string', indexes: ['idx_cs'] } }, indexes: ['idx_cs(amount)'], steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); },
            async function up() { await this.createIndex({ tableName: 'CsItem', columnName: 'amount_new', indexName: 'idx_cs' }); await this.context.execute(copy); },
            async function up() { await this.dropColumn({ tableName: 'CsItem', name: 'amount' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'the old one gets another name and goes later': { ...amount, steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); await this.context.execute(copy); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount', newName: 'amount_old' }); await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
            async function up() { await this.dropColumn({ tableName: 'CsItem', name: 'amount_old' }); },
        ] },
        'twice': { ...amount, today: { amount: 'integer' }, row: { amount: 6 }, steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); await this.context.execute(copy); },
            async function up() { await this.dropColumn({ tableName: 'CsItem', name: 'amount' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'integer', nullable: true }); },
            async function up() { await this.context.execute(`UPDATE ${q('CsItem')} SET ${q('amount_new')} = 6`); },
            async function up() { await this.dropColumn({ tableName: 'CsItem', name: 'amount' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'the new one gets an index, a rule and another type before its name': { ...amount, indexes: ['idx_cs_new(amount)'], steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'integer', nullable: true }); },
            async function up() {
                await this.createIndex({ tableName: 'CsItem', columnName: 'amount', indexName: 'idx_cs_old' });
                await this.createIndex({ tableName: 'CsItem', columnName: 'amount_new', indexName: 'idx_cs_new' });
                await this.addCheck({ tableName: 'CsItem', name: 'amount', check: 'amount < 100', checkName: 'ck_cs_old' });
                await this.addCheck({ tableName: 'CsItem', name: 'amount_new', check: 'amount_new < 100' });
            },
            async function up() {
                await this.dropCheck({ tableName: 'CsItem', name: 'amount_new', check: 'amount_new < 100' });
                await this.dropIndex({ tableName: 'CsItem', indexName: 'idx_cs_new' });
                await this.alterColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', typeSize: 60, nullable: true });
                await this.createIndex({ tableName: 'CsItem', columnName: 'amount_new', indexName: 'idx_cs_new' });
                await this.context.execute(copy);
            },
            async function up() { await this.dropCheck({ tableName: 'CsItem', checkName: 'ck_cs_old' }); await this.dropColumn({ tableName: 'CsItem', name: 'amount' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'no other column has the name, and SQL fills the new one': { old: { amount: 'integer' }, today: { amount: 'integer', label: 'string' }, row: { amount: 5, label: 'A' }, steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'nick', type: 'string', nullable: true }); },
            async function up() { await this.context.execute(`UPDATE ${q('CsItem')} SET ${q('nick')} = 'A'`); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'nick', newName: 'label' }); },
        ] },
        'no other column has the name': { old: { amount: 'integer' }, today: { amount: 'integer', label: 'string' }, row: { amount: 5, label: null }, steps: [
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'nick', type: 'string', nullable: true }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'nick', newName: 'label' }); },
        ] },
        'the first name comes again for another column': { old: { amount: 'integer', nick: 'string' }, today: { amount: 'integer', label: 'string', nick: 'integer' }, row: { amount: 5, label: null, nick: null }, steps: [
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'nick', newName: 'label' }); },
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'nick', type: 'integer', nullable: true }); },
        ] },
        'the first name comes again for another column, and a migration put the row in': { old: { amount: 'integer', nick: 'string' }, today: { amount: 'integer', label: 'string', nick: 'integer' }, row: { amount: 5, label: null, nick: null }, added: { amount: 5, label: '7', nick: null }, steps: [
            async function up() { await this.context.execute(`INSERT INTO ${q('CsItem')} (title, amount, nick) VALUES ('a', 5, '7')`); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'nick', newName: 'label' }); },
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'nick', type: 'integer', nullable: true }); },
        ] },
        'rules that go before the column gets another type': { ...amount, steps: [
            async function up() {
                await this.addCheck({ tableName: 'CsItem', name: 'amount', check: 'amount < 100' });
                await this.addCheck({ tableName: 'CsItem', name: 'amount', check: 'amount > 1', checkName: 'ck_cs' });
            },
            async function up() {
                await this.dropCheck({ tableName: 'CsItem', name: 'amount', check: 'amount < 100' });
                await this.dropCheck({ tableName: 'CsItem', checkName: 'ck_cs' });
                await this.alterColumn({ tableName: 'CsItem', name: 'amount', type: 'string', nullable: true });
            },
        ] },
        'a computed value changes, and its column gets another type': {
            old: { amount: 'integer', more: { type: 'integer', computedSql: 'amount * 2' } }, today: { amount: 'string', more: { type: 'integer', computedSql: 'length(amount)' } }, row: { amount: '5', more: 1 }, steps: [
                async function up() { await this.alterColumn({ tableName: 'CsItem', name: 'more', type: 'integer', nullable: true, computedSql: 'amount * 3' }); },
                async function up() {
                    await this.dropColumn({ tableName: 'CsItem', name: 'more' });
                    await this.alterColumn({ tableName: 'CsItem', name: 'amount', type: 'string', nullable: true });
                    await this.addColumn({ tableName: 'CsItem', name: 'more', type: 'integer', nullable: true, computedSql: 'length(amount)' });
                },
            ],
        },
        'a rule goes along to the new name': { old: { amount: 'integer' }, today: { label: { type: 'integer', check: 'label < 100' } }, row: { label: 5 }, steps: [
            async function up() { await this.addCheck({ tableName: 'CsItem', name: 'amount', check: 'amount < 100' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount', newName: 'label' }); },
        ] },
        'rules, an index and a computed column go along to the new name': {
            old: { amount: 'integer' }, today: { label: { type: 'integer', check: 'label < 100', checkName: 'ck_cs', indexes: ['idx_cs'] }, more: { type: 'integer', computedSql: 'label + 1' } }, row: { label: 5, more: 6 }, indexes: ['idx_cs(label)', 'idx_more(more)'], steps: [
                async function up() {
                    await this.addCheck({ tableName: 'CsItem', name: 'amount', check: 'amount < 100', checkName: 'ck_cs' });
                    await this.addColumn({ tableName: 'CsItem', name: 'more', type: 'integer', nullable: true, computedSql: 'amount + 1' });
                    await this.createIndex({ tableName: 'CsItem', columnName: 'amount', indexName: 'idx_cs' });
                    await this.createIndex({ tableName: 'CsItem', columnName: 'more', indexName: 'idx_more' });
                },
                async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount', newName: 'label' }); },
            ],
        },
        'two columns that were there from the start: one goes, and the other takes its name': { old: { amount: 'integer', amount_new: 'string' }, today: { amount: 'string' }, row: { amount: null }, steps: [
            async function up() { await this.dropColumn({ tableName: 'CsItem', name: 'amount' }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
        'the same in one migration, and the name comes again': { old: { amount: 'integer', amount_new: 'string' }, today: { amount: 'string', amount_new: 'integer' }, row: { amount: null, amount_new: null }, steps: [
            async function up() {
                await this.dropColumn({ tableName: 'CsItem', name: 'amount' });
                await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' });
            },
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'integer', nullable: true }); },
        ] },
        'the name goes first and comes again': { old: { amount: 'integer' }, today: { amount: 'string' }, row: { amount: null }, steps: [
            async function up() { await this.dropColumn({ tableName: 'CsItem', name: 'amount' }); },
            async function up() { await this.addColumn({ tableName: 'CsItem', name: 'amount_new', type: 'string', nullable: true }); },
            async function up() { await this.renameColumn({ tableName: 'CsItem', name: 'amount_new', newName: 'amount' }); },
        ] },
    };
};

for (const eng of engines('column-swap')) {
    const q = eng.quote;
    for (const [name, { old, today, steps, row, added, indexes = [] }] of Object.entries(cases(q))) test(`[${eng.name}] ${name}`, eng.opts, async (t) => {
        const config = eng.target();
        class CsContext extends context { constructor() { super(); this.env(config); } }
        const db = new CsContext();
        await db._ensureReady();
        const drop = async () => { for (const name of TABLES) await db.execute(`DROP TABLE IF EXISTS ${q(name)}`); };
        await drop();
        t.after(drop);
        /** `made`: what createTable() finds in the class. */
        const migrator = (made) => runner(db, [async function up() { await this.createTable(table(made)); }, ...steps]);
        const look = async (when) => {
            const columns = (await db._SQLEngine.getTableInfo('CsItem')).map(c => [c.name, /int/i.test(c.type || c.data_type) ? 'integer' : 'string']).sort();
            assert.deepEqual(columns, Object.entries({ id: 'integer', title: 'string', ...today }).map(([name, type]) => [name, type.type || type]).sort(), `${when}: the columns`);
            assert.deepEqual((await db.database.listIndexes('CsItem')).filter(i => /^idx_/.test(i.name)).map(i => `${i.name}(${i.columns})`), indexes, `${when}: the indexes`);
            return (await db.query(`SELECT * FROM ${q('CsItem')} ORDER BY id`)).map(({ id: _id, title, ...rest }) => { assert.equal(title, 'a'); return rest; });
        };
        const filled = async () => { await drop(); await runner(db, [async function up() { await this.createTable(table(old)); }]).migrate(); await db.execute(`INSERT INTO ${q('CsItem')} (title, amount) VALUES ('a', 5)`); };

        const fresh = added ? [added === true ? row : added] : [];
        await filled();
        await migrator(today).migrate();
        assert.deepEqual(await look('a database with rows'), [row, ...fresh]);

        await filled();
        await runScript(db, (await migrator(today).generateScript(null, null, { appliedMigrations: await db.database.getAppliedMigrations() })).sql);
        assert.deepEqual(await look('the script for a database with rows'), [row, ...fresh]);

        await drop();
        await migrator(today).migrate();
        assert.deepEqual(await look('a new database'), fresh);

        await drop();
        await runScript(db, (await migrator(today).generateScript()).sql);
        assert.deepEqual(await look('the script for a new database'), fresh);

        // As when a migration fails, and the rest comes after it is mended.
        await drop();
        for (let step = 1; step <= steps.length + 1; step++) await migrator(today).migrate(`Step${step}`);
        assert.deepEqual(await look('a new database, one migration at a time'), fresh);
        assert.equal(await db._SQLEngine.tableExists(`${TABLES[1]}_run`), false);

        await drop();
        await migrator(today).migrate('Step1');
        await runScript(db, (await migrator(today).generateScript(null, null, { appliedMigrations: await db.database.getAppliedMigrations() })).sql);
        assert.deepEqual(await look('a new database, the first migration and a script for the rest'), fresh);
        assert.equal(await db._SQLEngine.tableExists(`${TABLES[1]}_run`), false);
    });
}

for (const eng of engines('column-swap-rules')) test(`[${eng.name}] addCheck() does not take another rule for its own`, eng.opts, async () => {
    class CsRule { id(db) { db.integer().primary().auto(); } a(db) { db.integer().default(1); } b(db) { db.integer().default(1); } }
    const { db, migration } = await eng.open([CsRule]);
    const q = eng.quote;
    const takes = async (a, b) => db.execute(`INSERT INTO ${q('CsRule')} (${q('a')}, ${q('b')}) VALUES (${a}, ${b})`).then(() => true, () => false);
    const state = async () => [await takes(50, 1), await takes(1, 50), await takes(0, 1), await takes(1, 0)];
    const first = { tableName: 'CsRule', name: 'a', check: 'a BETWEEN 1 AND 99 AND b < 9' }, second = { tableName: 'CsRule', name: 'b', check: 'b BETWEEN 1 AND 99 AND a < 9' };
    // MySQL gives such a rule the table, for it names two columns.
    await migration.addCheck(first);
    assert.deepEqual(await state(), [true, false, false, true]);
    await db.execute(`DELETE FROM ${q('CsRule')}`);
    await migration.addCheck(second);
    assert.deepEqual(await state(), [false, false, false, false]);
    // Each is there already: nothing happens. One goes, and the other stays.
    await migration.addCheck(first);
    await migration.addCheck(second);
    await migration.dropCheck(first);
    assert.deepEqual(await state(), [false, true, true, false]);
    await migration.dropCheck(second);
    assert.deepEqual(await state(), [true, true, true, true]);
    await db.execute(`DROP TABLE ${q('CsRule')}`);
});

test('the words in a migration beside the calls that say what they do', () => {
    class Example {
        async up() {
            // a comment names commented
            await this.addColumn({ tableName: 'T', name: 'read', type: 'string' });
            await this.alterColumn({ tableName: 'T', table: { name: 'nested', type: 'string' } });
            await this.dropColumn({ tableName: 'T', name: 'dropped' });
            await this.context.execute(`UPDATE T SET filled = 'it''s' || "copied"`);
        }
        async unread() { await this.dropColumn({ tableName: 'T', name: Example.old }); }
        async older(columns) { await this.dropColumn(columns.old); }
    }
    const words = otherWords(Example.prototype.up);
    assert.deepEqual(['read', 'nested', 'dropped', 'commented', 'filled', 'copied'].filter(word => words.has(word)), ['filled', 'copied']);
    assert.deepEqual(columnChanges(Example.prototype.up), [{ call: 'dropColumn', tableName: 'T', name: 'dropped' }]);
    // Which column goes is not known.
    assert.deepEqual([otherWords(Example.prototype.unread), otherWords(Example.prototype.older)], [null, null]);
});

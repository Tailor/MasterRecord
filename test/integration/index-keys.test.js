/**
 * 1.62.0: an index key can say what a row counts as (`ifNull`, `lower`), a condition can compare with a range or a
 * list, a sort says where rows without a value go, and a conditional aggregate takes a range.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';
import { expressionsOf, readKey } from '../../Migrations/indexKeys.js';
import { PlannedSchema } from '../../Migrations/plannedSchema.js';

const { default: masterrecord } = await import('../../MasterRecord.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-index-keys-'));
process.env.master = process.env.master || 'testing';
process.env.MR_SILENT_MIGRATIONS = 'true';
after(async () => { await masterrecord.context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

class IkTag {
    static compositeIndexes = [
        { columns: [{ column: 'tenant_id', ifNull: 0 }, { column: 'name', lower: true }], unique: true },
    ];
    id(db) { db.integer().primary().auto(); }
    tenant_id(db) { db.integer().nullable(); }
    name(db) { db.string().notNullable(); }
    note(db) { db.string().nullable(); }
    lower(db) { db.string().nullable(); }
    flags(db) { db.integer().default(0); }
    kind(db) { db.string().nullable(); }
}
class IkTask {
    id(db) { db.integer().primary(); }
    due_at(db) { db.bigint().nullable(); }
    kind(db) { db.string().nullable(); }
}
const own = (target) => target && { ...target, database: `mr_ikeys_${process.pid}` };
const ENGINES = [
    { name: 'sqlite', envVar: '', target: { type: 'sqlite', connection: path.join(root, 'keys.sqlite3') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: own(mysqlTarget()) },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: own(postgresTarget()) },
];

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    const inDatabase = async (use) => {
        class keysContext extends masterrecord.context { constructor() { super(); this.env(eng.target); this.dbset(IkTag); this.dbset(IkTask); } }
        const ctx = new keysContext();
        await ctx.database.ensureCreated();
        const schema = new masterrecord.schema(keysContext);
        try { await use(ctx, schema); } finally {
            await schema.context.close();
            await ctx.database.ensureDeleted();
            await ctx.close();
        }
    };
    const refused = (promise) => assert.rejects(promise, /unique|duplicate/i);
    const named = async (ctx, name) => (await ctx.database.listIndexes('IkTag')).find((i) => i.name === name);

    test(`${eng.name}: a unique index over what a row counts as`, { skip, timeout: 60000 }, async () => {
        await inDatabase(async (ctx, schema) => {
            // The one that the class declares.
            const declared = await named(ctx, 'idx_iktag_tenant_id_name');
            assert.equal(declared.unique, true);
            assert.deepEqual(declared.columns, []);
            assert.match(declared.keys[0].expression, /coalesce\(.*tenant_id.*0\)/i);
            assert.match(declared.keys[1].expression, /lower\(.*name.*\)/i);
            await ctx.IkTag.insert({ name: 'Urgent' });
            await refused(ctx.IkTag.insert({ name: 'URGENT' }));
            await ctx.IkTag.insert({ name: 'urgent', tenant_id: 1 });
            await refused(ctx.IkTag.insert({ name: 'uRGENT', tenant_id: 1 }));
            await refused(ctx.IkTag.insert({ name: 'urgent', tenant_id: 0 }));

            // Several columns, a text with quotes, a plain key that goes down.
            await ctx.IkTag.where('t => t.id > $$', 0).executeDelete();
            await schema.createCompositeIndex({ tableName: 'IkTag', indexName: 'ux_note', unique: true, columns: [{ column: 'note', ifNull: [{ column: 'kind' }, "it's * \\ (a), b"] }, { column: 'flags', order: 'desc' }] });
            const note = await named(ctx, 'ux_note');
            assert.deepEqual(note.keys.map((k) => [k.column, k.order]), [[null, 'asc'], ['flags', 'desc']]);
            assert.deepEqual(note.columns, ['flags']);
            assert.match(note.keys[0].expression, /s \* \\+ \(a\), b'/);
            await refused(ctx.IkTag.insert({ name: 'b', note: 'urgent', kind: 'x' }).then(() => ctx.IkTag.insert({ name: 'c', kind: 'urgent' })));

            // Asking for it again leaves it alone.
            await schema.createCompositeIndex({ tableName: 'IkTag', indexName: 'ux_note', unique: true, columns: [{ column: 'note', ifNull: 'other' }] });
            assert.deepEqual((await named(ctx, 'ux_note')).keys, note.keys);
        });
    });

    test(`${eng.name}: an index with an expression goes when one of its columns goes`, { skip, timeout: 60000 }, async () => {
        await inDatabase(async (ctx, schema) => {
            await schema.createCompositeIndex({ tableName: 'IkTag', indexName: 'ix_note', columns: ['flags', { column: 'note', ifNull: { column: 'kind' } }] });
            await schema.createCompositeIndex({ tableName: 'IkTag', indexName: 'ix_flags', columns: ['flags', { column: 'name', lower: true }] });
            // `lower` is a column of this table, and the function of that name in an index is not it.
            await schema.dropColumn({ tableName: 'IkTag', name: 'lower' });
            assert.ok(await named(ctx, 'ix_flags'));
            await schema.dropColumn({ tableName: 'IkTag', name: 'kind' });
            assert.equal(await named(ctx, 'ix_note'), undefined);
            assert.ok(await named(ctx, 'ix_flags'));
        });
    });

    test(`${eng.name}: a column of an expression gets another name, or another type`, { skip, timeout: 60000 }, async () => {
        await inDatabase(async (ctx, schema) => {
            await schema.createCompositeIndex({ tableName: 'IkTag', indexName: 'ux_note', unique: true, columns: [{ column: 'note', ifNull: { column: 'kind' }, order: 'desc' }, 'flags', { column: 'name', lower: true }] });
            await ctx.IkTag.insert({ name: 'one', note: 'kept' });
            await schema.renameColumn({ tableName: 'IkTag', name: 'note', newName: 'remark' });
            await schema.alterColumn({ tableName: 'IkTag', name: 'kind', type: 'text', nullable: true });
            const { unique, keys } = await named(ctx, 'ux_note');
            assert.equal(unique, true);
            assert.deepEqual(keys.map((k) => [k.column, k.order]), [[null, 'desc'], ['flags', 'asc'], [null, 'asc']]);
            assert.match(keys[0].expression, /remark/);
            assert.ok(await named(ctx, 'idx_iktag_tenant_id_name'));
            assert.equal(await ctx.IkTag.count(), 1);
        });
    });

    test(`${eng.name}: a condition with a range or a list`, { skip: skip || (eng.name === 'mysql' && 'MySQL has no partial indexes'), timeout: 60000 }, async () => {
        await inDatabase(async (ctx, schema) => {
            const make = (indexName, where) => schema.createIndex({ tableName: 'IkTag', columnName: 'note', indexName, unique: true, where });
            await make('ux_flagged', { column: 'flags', greaterThan: 0 });
            await make('ux_kinds', { all: [{ column: 'kind', in: ['a', 'b'] }, { column: 'flags', atMost: 0 }] });
            await ctx.IkTag.insert({ name: 'one', note: 'n' });
            await ctx.IkTag.insert({ name: 'two', note: 'n' });
            await ctx.IkTag.insert({ name: 'three', note: 'n', flags: 1 });
            await refused(ctx.IkTag.insert({ name: 'four', note: 'n', flags: 2 }));
            await ctx.IkTag.insert({ name: 'five', note: 'n', kind: 'a' });
            await refused(ctx.IkTag.insert({ name: 'six', note: 'n', kind: 'b' }));
            await ctx.IkTag.insert({ name: 'seven', note: 'n', kind: 'c' });
        });
    });

    test(`${eng.name}: a guard refuses by a range and by a list`, { skip, timeout: 60000 }, async () => {
        await inDatabase(async (ctx, schema) => {
            await schema.createGuard({ tableName: 'IkTag', name: 'ik_guard', on: 'insert', message: 'not this one', refuseWhen: { any: [{ column: 'flags', lessThan: 0 }, { column: 'kind', notIn: ['a', 'b'] }] } });
            await assert.rejects(ctx.IkTag.insert({ name: 'one', flags: -1 }), /not this one/);
            await assert.rejects(ctx.IkTag.insert({ name: 'two', kind: 'c' }), /not this one/);
            await ctx.IkTag.insert({ name: 'three', kind: 'a' });
            await ctx.IkTag.insert({ name: 'four' });
            assert.equal(await ctx.IkTag.count(), 2);
        });
    });

    test(`${eng.name}: rows without a value stand where the sort says`, { skip, timeout: 60000 }, async () => {
        await inDatabase(async (ctx) => {
            await ctx.IkTask.insert([{ id: 1, due_at: 20 }, { id: 2 }, { id: 3, due_at: 10, kind: 'b' }, { id: 4, kind: 'a' }]);
            const ids = (query) => query.pluck('id');
            const byId = (query) => query.thenBy((t) => t.id);
            assert.deepEqual(await ids(byId(ctx.IkTask.orderBy((t) => t.due_at, { nulls: 'first' }))), [2, 4, 3, 1]);
            assert.deepEqual(await ids(byId(ctx.IkTask.orderBy('t => t.due_at', { nulls: 'last' }))), [3, 1, 2, 4]);
            assert.deepEqual(await ids(byId(ctx.IkTask.orderByDescending('due_at', { nulls: 'first' }))), [2, 4, 1, 3]);
            assert.deepEqual(await ids(byId(ctx.IkTask.orderByDescending('due_at', { nulls: 'last' }))), [1, 3, 2, 4]);
            // The second key, a page of it, and the whole sort turned round.
            const open = ctx.IkTask.orderBy('due_at', { nulls: 'last' }).thenByDescending('t => t.kind', { nulls: 'last' });
            assert.deepEqual(await ids(open), [3, 1, 4, 2]);
            assert.deepEqual(await ids(open.skip(1).take(2)), [1, 4]);
            assert.equal((await open.last()).id, 2);
            assert.equal((await open.first()).id, 3);
            // An order that takes its place has nothing of it left.
            assert.deepEqual(await ids(open.orderBy('t => t.id')), [1, 2, 3, 4]);
            const joined = ctx.IkTask.join(ctx.IkTask, (t) => t.id, (same) => same.id);
            assert.deepEqual((await joined.orderBy((same) => same.due_at, { nulls: 'last' }).thenByDescending((t) => t.id).pick((t) => t.id).toList()).map((r) => r.id), [3, 1, 4, 2]);
            assert.throws(() => ctx.IkTask.orderBy('due_at', { nulls: 'middle' }), /nulls: 'first'/);
            assert.throws(() => ctx.IkTask.orderBy('id').thenBy('due_at', { empty: 'last' }), /nulls: 'first'/);
        });
    });

    test(`${eng.name}: an aggregate over a range`, { skip, timeout: 60000 }, async () => {
        await inDatabase(async (ctx) => {
            await ctx.IkTask.insert([{ id: 1, due_at: 5 }, { id: 2, due_at: 10 }, { id: 3, due_at: 17, kind: 'a' }, { id: 4, due_at: 18, kind: 'b' }, { id: 5 }]);
            class Zero { constructor() { this.id = 0; } }
            const [row] = await ctx.IkTask.where('t => t.id > $$', new Zero().id).groupBy('t => t.id').aggregate({ n: 'count' }, { orderBy: ['id'] });
            assert.deepEqual(row, { id: 1, n: 1 });
            await ctx.IkTag.insert([{ name: 'a', flags: 5 }, { name: 'b', flags: 10, kind: 'x' }, { name: 'c', flags: 17, kind: 'y' }, { name: 'd', flags: 18 }]);
            await ctx.IkTag.executeUpdate({ note: 'all' });
            const [all] = await ctx.IkTag.groupBy('t => t.note').aggregate({
                overdue: ['count', 't => t.id', { when: { flags: { lessThan: 10 } } }],
                soon: ['count', 't => t.id', { when: { flags: { atLeast: 10, atMost: 17 } } }],
                later: ['sum', 't => t.flags', { when: { flags: { greaterThan: 10 }, kind: { isNull: true } } }],
                kinds: ['count', 't => t.id', { when: { kind: { isNull: false } } }],
                other: ['count', 't => t.id', { when: { kind: { notEquals: 'x' } } }],
                exact: ['count', 't => t.id', { when: { flags: { equals: 17 } } }],
            });
            assert.deepEqual(all, { note: 'all', overdue: 1, soon: 2, later: 18, kinds: 2, other: 1, exact: 1 });
            const wrong = (when) => ctx.IkTag.groupBy('t => t.note').aggregate({ n: ['count', 't => t.id', { when }] });
            await assert.rejects(wrong({ flags: { above: 3 } }), /no 'above'/);
            await assert.rejects(wrong({ flags: {} }), /empty object/);
            await assert.rejects(wrong({ flags: { lessThan: null } }), /takes one value/);
            await assert.rejects(wrong({ kind: { isNull: 'yes' } }), /true or false/);
        });
    });
}

test('a key that cannot be written is refused with its reason', () => {
    const key = (given) => () => readKey(given, 'ix', 'postgres');
    assert.throws(key({ column: 'a', ifNull: [] }), /empty list/);
    assert.throws(key({ column: 'a', ifNull: [0, { column: 'b' }] }), /the last of the list/);
    assert.throws(key({ column: 'a', ifNull: null }), /ifNull takes/);
    assert.throws(key({ column: 'a', ifNull: { column: 'b; DROP' } }), /ifNull takes/);
    assert.throws(key({ column: 'a', ifNull: { sql: 'now()' } }), /ifNull takes/);
    assert.throws(key({ column: 'a', lower: 'yes' }), /lower is true or false/);
    assert.throws(key({ column: 'a', upper: true }), /no option 'upper'/);
    assert.equal(readKey({ column: 'a', ifNull: "o'k", lower: true, order: 'desc' }, 'ix', 'postgres').sql, `lower(COALESCE("a", 'o''k')) DESC`);
    assert.equal(readKey({ column: 'a', ifNull: true }, 'ix', 'mysql').sql, '(COALESCE(`a`, TRUE))');
});

test('the expressions of an index are read from its statement', () => {
    assert.deepEqual(expressionsOf(`CREATE INDEX i ON "t"(COALESCE("a", ',)') DESC, "b", lower("c") COLLATE "NOCASE") WHERE ("d" > 0)`, 'sqlite'), [`COALESCE("a", ',)')`, null, 'lower("c")']);
    assert.deepEqual(expressionsOf('CREATE INDEX `i` ON `t`((lower(`a`)) DESC, `b`(10), `c`)', 'mysql'), ['(lower(`a`))', null, null]);
    assert.equal(typeof PlannedSchema, 'function');
});

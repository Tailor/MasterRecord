/**
 * 1.62.0: what masterrecord notes on a row cannot be seen in JSON, in a copy or in a log. Until then a row given to
 * add() carried its context there, and with it the settings of the database and their password. Also here: a SQLite
 * database in memory, and syncTable() naming a rule that the table does not have.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: masterrecord } = await import('../../MasterRecord.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-rows-'));
process.env.master = process.env.master || 'testing';
after(async () => { await masterrecord.context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

class RsChild { id(db) { db.integer().primary().auto(); } body(db) { db.string(); } RsParent(db) { db.belongsTo('RsParent', 'parent_id').nullable(); } }
class RsParent { id(db) { db.integer().primary().auto(); } body(db) { db.string(); } Children(db) { db.hasMany('RsChild', 'parent_id'); } Tags(db) { db.manyToMany('RsTag'); } }
class RsTag { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }

const own = (target) => target && { ...target, database: `mr_rows_${process.pid}` };
const ENGINES = [
    { name: 'sqlite', envVar: '', settings: { type: 'sqlite', connection: path.join(root, 'rows.sqlite3') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', settings: own(mysqlTarget()) },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', settings: own(postgresTarget()) },
];

/** JSON as a server writes it that marks what comes twice: a circle does not stop it. */
const sent = (value) => {
    const seen = new WeakSet();
    return JSON.stringify(value, (key, v) => {
        if (typeof v === 'bigint') return String(v);
        if (v && typeof v === 'object') { if (seen.has(v)) return '[seen]'; seen.add(v); }
        return v;
    });
};
const SECRET = 'rows-secret-word';
const showsColumnsOnly = (what, row) => {
    const extra = [...Object.keys(row), ...Object.keys({ ...row })].filter((key) => key.startsWith('_'));
    assert.deepEqual(extra, [], `${what}: only columns and relations`);
    for (const text of [sent(row), util.inspect(row, { depth: 8 })]) {
        assert.ok(!text.includes(SECRET) && !/__context|__entity|_dbConfig/.test(text), `${what}: nothing of the context`);
    }
};

for (const { name, envVar, settings } of ENGINES) {
    const skip = settings ? false : `set ${envVar} to run`;

    test(`${name}: a row shows its columns, whichever way masterrecord got it`, { skip, timeout: 60000 }, async () => {
        // `note` stands for the password: any setting of the connection that must not be sent.
        class rowsContext extends masterrecord.context { constructor() { super(); this.env({ ...settings, note: SECRET }); this.dbset(RsChild); this.dbset(RsParent); this.dbset(RsTag); } }
        const ctx = new rowsContext();
        await ctx.database.ensureCreated();
        const other = new rowsContext();
        try {
            const row = { body: 'one' };
            ctx.RsParent.add(row);
            showsColumnsOnly('added', row);
            await ctx.saveChanges();
            showsColumnsOnly('added and saved', row);
            assert.deepEqual(JSON.parse(JSON.stringify(row)), { body: 'one', id: row.id });
            row.body = 'two';
            showsColumnsOnly('changed', row);
            await ctx.saveChanges();
            assert.equal((await ctx.RsParent.asNoTracking().findById(row.id)).body, 'two', 'it is tracked all the same');

            const made = Object.assign(new RsParent(), { body: 'of the class' });
            ctx.RsParent.add(made);
            await ctx.saveChanges();
            showsColumnsOnly('an object of the class', made);

            const parent = { body: 'p', Children: [{ body: 'c1' }, { body: 'c2' }], Tags: [{ name: 't' }] };
            const [child] = parent.Children, [tag] = parent.Tags;
            ctx.RsParent.add(parent);
            await ctx.saveChanges();
            showsColumnsOnly('a row with rows', parent);
            showsColumnsOnly('its child', child);
            showsColumnsOnly('its tag', tag);
            assert.equal(await ctx.RsChild.where('c => c.parent_id == $$', parent.id).count(), 2);

            const late = { body: 'c3', RsParent: { body: 'new parent' } }, itsParent = late.RsParent;
            ctx.RsChild.add(late);
            await ctx.saveChanges();
            showsColumnsOnly('a child', late);
            showsColumnsOnly('its new parent', itsParent);

            const known = { id: row.id, body: 'two' };
            other.RsParent.track(known);
            showsColumnsOnly('tracked', known);
            other.clearChangeTracker();

            const read = await ctx.RsParent.asNoTracking().where('p => p.id == $$', row.id).single();
            showsColumnsOnly('read without tracking', read);
            other.attach(read, { body: 'three' });
            showsColumnsOnly('attached', read);
            await other.saveChanges();
            assert.equal((await ctx.RsParent.asNoTracking().findById(row.id)).body, 'three');
            showsColumnsOnly('made by new()', ctx.RsTag.new());

            ctx.RsTag.remove(tag);
            showsColumnsOnly('removed', tag);
            await ctx.saveChanges();
            assert.equal(await ctx.RsTag.where('t => t.id == $$', tag.id).count(), 0);

            // The context itself, and what is in it.
            for (const text of [JSON.stringify(ctx), sent({ ctx, all: ctx.RsParent }), util.inspect(ctx, { depth: 9 }), util.inspect({ ctx })]) {
                assert.ok(!text.includes(SECRET) && (!settings.password || !text.includes(`password`)), text.slice(0, 200));
            }
            assert.deepEqual(JSON.parse(JSON.stringify(ctx)), { context: 'rowsContext' });
        } finally {
            ctx.clearChangeTracker();
            await other.close();
            await ctx.database.ensureDeleted();
            await ctx.close();
        }
    });

    test(`${name}: syncTable() names a rule that the table does not have`, { skip, timeout: 60000 }, async (t) => {
        class RsRule { id(db) { db.integer().primary().auto(); } qty(db) { db.integer().notNullable(); } size(db) { db.integer().notNullable().check('size > 0', 'ck_rs_size'); } }
        class RsRuled { id(db) { db.integer().primary().auto(); } qty(db) { db.integer().notNullable().check('qty >= 0', 'ck_rs_qty'); } size(db) { db.integer().notNullable().check('size > 0', 'ck_rs_size'); } }
        const rows = settings.type === 'sqlite' ? { ...settings, connection: path.join(root, 'rule.sqlite3') } : { ...settings, database: `${settings.database}_r` };
        const contextOn = (model) => class ruleContext extends masterrecord.context { constructor() { super(); this.env({ ...rows }); this.dbset(model, 'RsRule'); } };
        const before = new (contextOn(RsRule))();
        await before.database.ensureCreated();
        const now = new (contextOn(RsRuled))();
        try {
            const schema = new (class extends masterrecord.schema {})(now.constructor);
            await schema.init({});
            const entity = now.__entities.find((e) => e.__name === 'RsRule');
            const said = [];
            t.mock.method(console, 'log', (line) => said.push(String(line)));
            const missing = () => said.splice(0).filter((line) => /has a rule in its class/.test(line));
            await schema.syncTable(entity);
            const lines = missing();
            assert.equal(lines.length, 1, 'the rule that is there is not named');
            assert.match(lines[0], /RsRule\.qty .*qty >= 0.*addCheck\(\)/);
            await schema.addCheck({ tableName: 'RsRule', name: 'qty', check: 'qty >= 0', checkName: 'ck_rs_qty' });
            said.length = 0;
            await schema.syncTable(entity);
            assert.deepEqual(missing(), []);
            await assert.rejects(now[entity.__name].insert({ qty: -1, size: 1 }), /ck_rs_qty|CHECK/i);
        } finally {
            t.mock.restoreAll();
            await now.close();
            await before.database.ensureDeleted();
            await before.close();
        }
    });
}

test('sqlite: a database in memory makes no file, belongs to its context and is empty again after ensureDeleted()', async () => {
    const at = path.join(root, 'project');
    fs.mkdirSync(at);
    const cwd = process.cwd();
    process.chdir(at);
    try {
        class memoryContext extends masterrecord.context { constructor() { super(); this.env({ type: 'sqlite', connection: ':memory:' }); this.dbset(RsTag); } }
        const a = new memoryContext(), b = new memoryContext();
        assert.equal(await a.database.ensureCreated(), true);
        assert.equal(await b.database.ensureCreated(), true, 'another context has another database');
        await a.RsTag.insert([{ name: 'x' }, { name: 'y' }]);
        assert.deepEqual([await a.RsTag.count(), await b.RsTag.count()], [2, 0]);
        await assert.rejects(a.transaction(async () => { await a.RsTag.insert({ name: 'z' }); throw new Error('undo'); }), /undo/);
        assert.equal(await a.RsTag.count(), 2);
        await a.database.backup(path.join(at, 'copy.sqlite3'));
        assert.ok(fs.statSync(path.join(at, 'copy.sqlite3')).size > 0);
        await a.database.ensureDeleted();
        assert.equal(await a.database.ensureCreated(), true);
        assert.equal(await a.RsTag.count(), 0);
        await a.close();
        await b.close();
        assert.deepEqual(fs.readdirSync(at), ['copy.sqlite3']);
    } finally {
        process.chdir(cwd);
    }
});

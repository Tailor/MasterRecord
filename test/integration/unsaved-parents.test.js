/**
 * A new row that points at a parent OBJECT, on every engine: one parent is
 * saved, before the row, and the row gets its key.
 *
 * Up to 1.50.0 the row was saved with NULL and no error: the clean row was built
 * before the parent had a key. A parent on the navigation (`child.Parent =`)
 * that nobody added was not saved at all, and one on the foreign key
 * (`child.parent_id =`) that was added too was saved twice.
 *
 * The tables have real foreign keys, so a wrong order fails.
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js).
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());

class UpOwner {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().nullable(); }
    UpItem(db) { db.hasMany('UpItem', 'owner_id'); }
}
class UpBrand {                                         // a key the caller gives
    code(db) { db.string().primary(); }
    name(db) { db.string().nullable(); }
}
class UpItem {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().nullable(); }
    UpOwner(db) { db.belongsTo('UpOwner', 'owner_id').nullable(); }
    brand(db) { db.belongsTo('UpBrand', 'brand_code').nullable(); }     // not named after its table
    UpTag(db) { db.manyToMany('UpTag'); }
    beforeSave() { if (this.name === 'needs an owner') this.UpOwner = named(UpOwner, 'from the hook'); }
}
class UpTag {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().nullable(); }
}
class UpNode {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().nullable(); }
    up(db) { db.belongsTo('UpNode', 'up_id').nullable(); }
}
class UpAnimal {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().nullable(); }
}
class UpDog { barks(db) { db.integer().nullable(); } }
class UpVisit {
    id(db) { db.integer().primary().auto(); }
    UpAnimal(db) { db.belongsTo('UpAnimal', 'animal_id').nullable(); }
}

class UpNote {                                          // the foreign key is declared as a column too
    id(db) { db.integer().primary().auto(); }
    owner_id(db) { db.integer().nullable(); }
    UpOwner(db) { db.belongsTo('UpOwner', 'owner_id').nullable(); }
}

const named = (Cls, name, more = {}) => Object.assign(new Cls(), { name }, more);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-unsaved-parents-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function fresh(eng, prefix = '') {
    const master = `unsavedparents_${eng.name}`;
    const ctxName = `UnsavedParentsCtx${prefix}_${eng.name}`;
    const envDir = path.join(root, master + prefix, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() {
            super();
            this.tablePrefix = prefix;
            this.env(envDir);
            for (const model of [UpOwner, UpBrand, UpItem, UpTag, UpNode, UpAnimal, UpVisit, UpNote]) this.dbset(model);
            this.dbset(UpDog, { extends: UpAnimal });
        }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const pk = eng.name === 'sqlite' ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : eng.name === 'mysql' ? 'INT AUTO_INCREMENT PRIMARY KEY' : 'SERIAL PRIMARY KEY';
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    if (eng.name === 'sqlite') ctx._SQLEngine.db.pragma('foreign_keys = ON');
    const t = (n) => q(prefix + n);
    const id = `${q('id')} ${pk}`;
    const name = `${q('name')} VARCHAR(100) NULL`;
    const fk = (col, table, key = 'id', type = 'INTEGER') => [`${q(col)} ${type} NULL`, `FOREIGN KEY (${q(col)}) REFERENCES ${t(table)} (${q(key)})`];
    const create = (table, ...parts) => {
        const cols = parts.flat();
        const last = (p) => /^FOREIGN KEY/.test(p);
        return run(`CREATE TABLE ${t(table)} (${[...cols.filter(p => !last(p)), ...cols.filter(last)].join(', ')})`);
    };
    for (const table of ['UpNote', 'UpItemUpTag', 'UpItem', 'UpOwner', 'UpBrand', 'UpTag', 'UpNode', 'UpVisit', 'UpAnimal']) await run(`DROP TABLE IF EXISTS ${t(table)}`);
    await create('UpOwner', id, name);
    await create('UpBrand', `${q('code')} VARCHAR(100) PRIMARY KEY`, name);
    await create('UpItem', id, name, fk('owner_id', 'UpOwner'), fk('brand_code', 'UpBrand', 'code', 'VARCHAR(100)'));
    await run(`CREATE UNIQUE INDEX ${q(`ux_${prefix}upitem_name`)} ON ${t('UpItem')} (${q('name')})`);
    await create('UpTag', id, name);
    await create('UpItemUpTag', id, fk('upitem_id', 'UpItem'), fk('uptag_id', 'UpTag'));
    await create('UpNode', id, name, fk('up_id', 'UpNode'));
    await create('UpAnimal', id, name, `${q('barks')} INTEGER NULL`, `${q('discriminator')} VARCHAR(100) NULL`);
    await create('UpVisit', id, fk('animal_id', 'UpAnimal'));
    await create('UpNote', id, fk('owner_id', 'UpOwner'));
    /** The rows as the table holds them. */
    ctx.stored = async (table) => {
        const sql = `SELECT * FROM ${t(table)} ORDER BY 1`;
        return eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(sql).all() : ctx.query(sql);
    };
    /** `item > owner` for each item, by name. */
    ctx.links = async () => {
        const owners = new Map((await ctx.stored('UpOwner')).map(o => [o.id, o.name]));
        return (await ctx.stored('UpItem')).map(i => `${i.name} > ${i.owner_id === null ? null : owners.get(i.owner_id)}`).sort();
    };
    return ctx;
}

const quietly = async (fn) => {
    const error = console.error;
    console.error = () => {};
    try { return await fn(); } finally { console.error = error; }
};

const WAYS = {
    'add()': (ctx, values) => { const row = Object.assign(new UpItem(), values); ctx.UpItem.add(row); return row; },
    '.new()': (ctx, values) => Object.assign(ctx.UpItem.new(), values),
};
const FORMS = ['owner_id', 'UpOwner'];
const ADDED = { 'not added': 0, 'added first': -1, 'added last': 1 };

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;
    const each = (title, fn) => test(`[${eng.name}] ${title}`, { skip }, fn);

    for (const [way, make] of Object.entries(WAYS)) for (const form of FORMS) {
        for (const [when, order] of Object.entries(ADDED)) for (const n of [1, 3]) {
            each(`${way} × ${n}, item.${form} = new owner, ${when}: one owner each, and its key`, async () => {
                const ctx = await fresh(eng);
                const owners = [];
                const items = [];
                for (let i = 0; i < n; i++) {
                    const owner = named(UpOwner, `o${i}`);
                    if (order < 0) ctx.UpOwner.add(owner);
                    items.push(make(ctx, { name: `i${i}`, [form]: owner }));
                    if (order > 0) ctx.UpOwner.add(owner);
                    owners.push(owner);
                }
                await ctx.saveChanges();

                const expected = owners.map((_, i) => `i${i} > o${i}`);
                assert.deepEqual(await ctx.links(), expected);
                const stored = await ctx.stored('UpOwner');
                assert.equal(stored.length, n, 'each owner once');
                owners.forEach((o, i) => {
                    assert.equal(o.id, stored.find(s => s.name === `o${i}`).id, 'the object has its new key');
                    assert.equal(items[i].owner_id, o.id, 'and so has the foreign key of the item');
                });

                await ctx.saveChanges();
                assert.deepEqual(await ctx.links(), expected, 'saving again writes nothing');
                owners[0].name = 'renamed';
                await ctx.saveChanges();
                assert.equal((await ctx.links())[0], 'i0 > renamed', 'the owner is tracked like an added one');
            });
        }

        each(`${way}, item.${form}: three items share one new owner`, async () => {
            const ctx = await fresh(eng);
            const owner = named(UpOwner, 'o');
            for (const name of ['a', 'b', 'c']) make(ctx, { name, [form]: owner });
            await ctx.saveChanges();
            assert.deepEqual(await ctx.links(), ['a > o', 'b > o', 'c > o']);
            assert.equal((await ctx.stored('UpOwner')).length, 1);
        });

        for (const n of [1, 3]) each(`${way} × ${n}, item.${form} = an owner that is saved`, async () => {
            const ctx = await fresh(eng);
            const justSaved = named(UpOwner, 'just saved');
            ctx.UpOwner.add(justSaved);
            await ctx.saveChanges();
            const owners = {
                'just saved': justSaved,
                loaded: await ctx.UpOwner.first(),
                untracked: await ctx.UpOwner.asNoTracking().first(),
                'given by insert()': await ctx.UpOwner.insert({ name: 'inserted' }),
            };
            for (const [how, owner] of Object.entries(owners)) {
                for (let i = 0; i < n; i++) make(ctx, { name: `${how} ${i}`, [form]: owner });
                await ctx.saveChanges();
            }
            assert.equal((await ctx.stored('UpOwner')).length, 2, 'no owner is saved again');
            for (const link of await ctx.links()) {
                assert.equal(link.split(' > ')[1], link.startsWith('given') ? 'inserted' : 'just saved', link);
            }
        });

        for (const added of [true, false]) each(`${way}, item.${form}: a failed save, tried again${added ? ', owner added last' : ''}`, async () => {
            const ctx = await fresh(eng);
            await ctx.UpItem.insert({ name: 'taken' });
            const owner = named(UpOwner, 'o');
            const items = ['one', 'taken'].map(name => make(ctx, { name, [form]: owner }));
            if (added) ctx.UpOwner.add(owner);
            await quietly(() => assert.rejects(() => ctx.saveChanges()));
            assert.equal((await ctx.stored('UpOwner')).length, 0, 'rolled back with the items');
            items[1].name = 'two';
            await ctx.saveChanges();
            assert.deepEqual(await ctx.links(), ['one > o', 'taken > null', 'two > o']);
        });

        each(`${way}, item.${form}: after a failed save the item can be given another owner`, async () => {
            const ctx = await fresh(eng);
            await ctx.UpItem.insert({ name: 'taken' });
            const saved = await ctx.UpOwner.insert({ name: 'saved' });
            const item = make(ctx, { name: 'taken', [form]: named(UpOwner, 'o') });
            await quietly(() => assert.rejects(() => ctx.saveChanges()));
            Object.assign(item, { name: 'free', [form]: saved.id });
            await ctx.saveChanges();
            assert.equal((await ctx.links())[0], 'free > saved');
            assert.deepEqual((await ctx.stored('UpOwner')).map(o => o.name), ['saved'], 'the owner nobody added or points at is not saved');
        });
    }

    each('bulkCreate() takes new owners in both forms', async () => {
        const ctx = await fresh(eng);
        const shared = named(UpOwner, 'shared');
        await ctx.bulkCreate('UpItem', [{ name: 'a', owner_id: shared }, { name: 'b', UpOwner: shared }, { name: 'c', UpOwner: named(UpOwner, 'own') }]);
        assert.deepEqual(await ctx.links(), ['a > shared', 'b > shared', 'c > own']);
        assert.equal((await ctx.stored('UpOwner')).length, 2);
    });

    each('insert() takes the key of a saved owner and refuses a new one', async () => {
        const ctx = await fresh(eng);
        const owner = await ctx.UpOwner.insert({ name: 'o' });
        for (const form of FORMS) {
            const row = await ctx.UpItem.insert({ name: form, [form]: owner });
            assert.equal(row.owner_id, owner.id);
            await assert.rejects(() => ctx.UpItem.insert({ name: 'x', [form]: named(UpOwner, 'new') }), /unsaved UpOwner; save it first or pass its key/);
        }
        assert.deepEqual(await ctx.links(), ['UpOwner > o', 'owner_id > o']);
    });

    each('a batch keeps the order the rows were added in, whether a row has a new owner or not', async () => {
        const ctx = await fresh(eng);
        const owners = ['o1', 'o2', 'o3'].map(name => named(UpOwner, name));
        for (const owner of owners) ctx.UpOwner.add(owner);
        for (const [name, owner] of [['a', owners[2]], ['b'], ['c', named(UpOwner, 'o4')], ['d']]) ctx.UpItem.add(named(UpItem, name, owner ? { owner_id: owner } : {}));
        await ctx.saveChanges();
        assert.deepEqual((await ctx.stored('UpItem')).map(i => i.name), ['a', 'b', 'c', 'd']);
        assert.deepEqual((await ctx.stored('UpOwner')).map(o => o.name), ['o1', 'o2', 'o3', 'o4']);
        assert.deepEqual(await ctx.links(), ['a > o3', 'b > null', 'c > o4', 'd > null']);
    });

    each('a parent has a new parent of its own: only the last row is added', async () => {
        const ctx = await fresh(eng);
        for (const line of ['x', 'y']) {
            let node = null;
            for (const level of [1, 2, 3, 4]) node = named(UpNode, `${line}${level}`, node ? { [level % 2 ? 'up' : 'up_id']: node } : {});
            ctx.UpNode.add(node);
        }
        await ctx.saveChanges();
        const rows = await ctx.stored('UpNode');
        const nameOf = new Map(rows.map(r => [r.id, r.name]));
        assert.deepEqual(rows.map(r => `${r.name} > ${nameOf.get(r.up_id) ?? null}`).sort(),
            ['x1 > null', 'x2 > x1', 'x3 > x2', 'x4 > x3', 'y1 > null', 'y2 > y1', 'y3 > y2', 'y4 > y3']);
    });

    each('a parent whose key the caller gives: saved once, or only linked when it is there', async () => {
        const ctx = await fresh(eng);
        await ctx.UpBrand.insert({ code: 'old', name: 'kept' });
        ctx.UpItem.add(named(UpItem, 'a', { brand_code: Object.assign(new UpBrand(), { code: 'new', name: 'n' }) }));
        ctx.UpItem.add(named(UpItem, 'b', { brand: Object.assign(new UpBrand(), { code: 'old', name: 'ignored' }) }));
        ctx.UpItem.add(named(UpItem, 'c', { brand: { code: 'plain', name: 'p' } }));
        await ctx.saveChanges();
        assert.deepEqual((await ctx.stored('UpItem')).map(i => [i.name, i.brand_code]), [['a', 'new'], ['b', 'old'], ['c', 'plain']]);
        assert.deepEqual((await ctx.stored('UpBrand')).map(b => `${b.code} ${b.name}`).sort(), ['new n', 'old kept', 'plain p']);
    });

    for (const form of FORMS) for (const [who, add] of Object.entries({
        owner: (ctx, o) => ctx.UpOwner.add(o),
        item: (ctx, o, i) => ctx.UpItem.add(i),
        both: (ctx, o, i) => { ctx.UpItem.add(i); ctx.UpOwner.add(o); },
    })) {
        each(`owner.UpItem = [item] and item.${form} = owner, ${who} added: each is saved once`, async () => {
            const ctx = await fresh(eng);
            const owner = named(UpOwner, 'o');
            const item = named(UpItem, 'i', { [form]: owner });
            owner.UpItem = [item];
            add(ctx, owner, item);
            await ctx.saveChanges();
            assert.deepEqual(await ctx.links(), ['i > o']);
            assert.equal((await ctx.stored('UpOwner')).length, 1);
            assert.equal(item.owner_id, owner.id);
        });
    }

    each('rows an owner carries: their other new parents are saved, a copy of the owner is not', async () => {
        const ctx = await fresh(eng);
        const brand = Object.assign(new UpBrand(), { code: 'b' });
        ctx.UpOwner.add(named(UpOwner, 'o', { UpItem: [{ name: 'i', brand, UpOwner: { name: 'copy' } }, { name: 'j', brand_code: brand }] }));
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links(), ['i > o', 'j > o']);
        assert.deepEqual((await ctx.stored('UpItem')).map(i => i.brand_code), ['b', 'b']);
        assert.equal((await ctx.stored('UpOwner')).length, 1);
    });

    each('an item, its owner and its tag, all new and all added', async () => {
        const ctx = await fresh(eng);
        const tag = named(UpTag, 't');
        const item = named(UpItem, 'i', { UpOwner: named(UpOwner, 'o'), UpTag: [tag] });
        ctx.UpItem.add(item);
        ctx.UpTag.add(tag);
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links(), ['i > o']);
        assert.equal((await ctx.stored('UpTag')).length, 1);
        assert.deepEqual((await ctx.stored('UpItemUpTag')).map(j => [j.upitem_id, j.uptag_id]), [[item.id, tag.id]]);
    });

    each('a parent of a derived type is saved as that type', async () => {
        const ctx = await fresh(eng);
        ctx.UpVisit.add(Object.assign(new UpVisit(), { UpAnimal: named(UpDog, 'rex', { barks: 1 }) }));
        ctx.UpVisit.add(Object.assign(new UpVisit(), { animal_id: named(UpAnimal, 'any') }));
        await ctx.saveChanges();
        const animals = await ctx.stored('UpAnimal');
        assert.deepEqual(animals.map(a => [a.name, a.discriminator, a.barks]).sort(), [['any', 'UpAnimal', null], ['rex', 'UpDog', 1]]);
        assert.deepEqual((await ctx.stored('UpVisit')).map(v => animals.find(a => a.id === v.animal_id).name), ['rex', 'any']);
        // Saved ones of both types, as plain objects with their keys: linked, not saved again.
        for (const a of animals) ctx.UpVisit.add(Object.assign(new UpVisit(), { UpAnimal: named(a.name === 'rex' ? UpDog : UpAnimal, 'x', { id: a.id }) }));
        await ctx.saveChanges();
        assert.equal((await ctx.stored('UpAnimal')).length, 2);
        assert.equal((await ctx.stored('UpVisit')).length, 4);
    });

    each('a foreign key that is declared as a column too is written once', async () => {
        const ctx = await fresh(eng);
        const owner = named(UpOwner, 'o');
        ctx.UpNote.add(Object.assign(new UpNote(), { UpOwner: owner }));
        ctx.UpNote.new().UpOwner = owner;
        await ctx.saveChanges();
        assert.deepEqual((await ctx.stored('UpNote')).map(n => n.owner_id), [owner.id, owner.id]);
    });

    each('table names with a prefix', async () => {
        const ctx = await fresh(eng, 'pre_');
        ctx.pre_UpItem.add(named(UpItem, 'a', { owner_id: named(UpOwner, 'o') }));
        ctx.pre_UpItem.add(named(UpItem, 'b', { UpOwner: named(UpOwner, 'p') }));
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links(), ['a > o', 'b > p']);
    });

    each('a beforeSave hook and a savingChanges listener may give a row its new owner; listeners see owners nobody added', async () => {
        const ctx = await fresh(eng);
        const seen = { savingChanges: [], savedChanges: [] };
        for (const event of Object.keys(seen)) {
            ctx.on(event, ({ entries }) => {
                seen[event] = entries.map(e => e.entity.name).sort();
                for (const { entity } of entries) if (event === 'savingChanges' && entity.name === 'c') entity.UpOwner = named(UpOwner, 'from the listener');
            });
        }
        ctx.UpItem.new().name = 'needs an owner';
        ctx.UpItem.add(named(UpItem, 'b', { UpOwner: named(UpOwner, 'o') }));
        ctx.UpItem.add(named(UpItem, 'c'));
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links(), ['b > o', 'c > from the listener', 'needs an owner > from the hook']);
        assert.deepEqual(seen.savingChanges, ['b', 'c', 'needs an owner', 'o']);
        assert.deepEqual(seen.savedChanges, ['b', 'c', 'from the hook', 'from the listener', 'needs an owner', 'o']);
        await ctx.saveChanges();
        assert.equal((await ctx.stored('UpOwner')).length, 3, 'saving again writes nothing');
    });

    each('inside a transaction: saved with it, and gone with it', async () => {
        const ctx = await fresh(eng);
        await ctx.transaction(async () => {
            ctx.UpItem.add(named(UpItem, 'kept', { owner_id: named(UpOwner, 'o') }));
            await ctx.saveChanges();
        });
        await assert.rejects(() => ctx.transaction(async () => {
            ctx.UpItem.add(named(UpItem, 'undone', { UpOwner: named(UpOwner, 'p') }));
            await ctx.saveChanges();
            throw new Error('undo');
        }), /undo/);
        assert.deepEqual(await ctx.links(), ['kept > o']);
        assert.equal((await ctx.stored('UpOwner')).length, 1);
    });

    each('what cannot be a parent is refused, and nothing is saved', async () => {
        const refused = async (values, message, Model = UpNode, table = 'UpNode') => {
            const ctx = await fresh(eng);
            ctx[table].add(named(Model, 'n', values));
            await quietly(() => assert.rejects(() => ctx.saveChanges(), message));
            assert.equal((await ctx.stored(table)).length, 0);
        };
        const a = named(UpNode, 'a');
        const b = named(UpNode, 'b', { up: a });
        a.up_id = b;
        await refused({ up: a }, /need each other's keys, so none can be saved first: UpNode -> UpNode -> UpNode/);
        const self = named(UpNode, 'self');
        self.up = self;
        await refused({ up: self }, /UpNode\.up is a UpNode without a key/);
        for (const field of ['up', 'up_id']) {
            await refused({ [field]: Promise.resolve(1) }, /UpNode\.up contains a Promise\. Did you forget to await/);
            await refused({ [field]: [1] }, /UpNode\.up must be a UpNode or its key, not an Array/);
            await refused({ [field]: new Date() }, /not a Date/);
        }
        await refused({ brand: new UpBrand() }, /key|columns/i, UpItem, 'UpItem');
    });
}

/**
 * Relations and lifecycle hooks of rows that are not queried but added, and
 * parents given to rows that are saved already, on every engine.
 *
 * Up to 1.51.0:
 *  - `row.parent_id = parent` on a queried row stored NULL, also for a saved
 *    parent, and `row.Parent = new Parent()` stored nothing;
 *  - after add() and a save, a new `row.parent_id` or `row.Parent` was not stored;
 *  - `parent.Kids = [child]` stored NULL when the child's belongsTo() field is not
 *    named after the parent's table;
 *  - add() dropped the hooks: only rows of `.new()` ran them.
 *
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

const id = (db) => db.integer().primary().auto();
const text = (db) => db.string().nullable();

/** What the hooks saw, in order. */
let ran = [];
const note = (hook, row) => ran.push(`${hook} ${row.name}`);

class CpParent {
    id(db) { id(db); }
    name(db) { text(db); }
    Kids(db) { db.hasMany('CpChild', 'parent_id'); }
}
class CpChild {                                         // the belongsTo is not named after its table
    id(db) { id(db); }
    name(db) { text(db); }
    mother(db) { db.belongsTo('CpParent', 'parent_id').nullable(); }
}
class CpDeclared {                                      // the foreign key is a column of the model too
    id(db) { id(db); }
    name(db) { text(db); }
    parent_id(db) { db.integer().nullable(); }
    CpParent(db) { db.belongsTo('CpParent', 'parent_id').nullable(); }
}
class CpSame {                                          // the foreign key IS the belongsTo
    id(db) { id(db); }
    name(db) { text(db); }
    parent_id(db) { db.belongsTo('CpParent', 'parent_id').nullable(); }
}
class CpCode {                                          // a key the caller gives
    code(db) { db.string().primary(); }
    name(db) { text(db); }
    Uses(db) { db.hasMany('CpUse', 'code_code'); }
}
class CpUse {
    id(db) { id(db); }
    name(db) { text(db); }
    theCode(db) { db.belongsTo('CpCode', 'code_code').nullable(); }
}
class CpUser {                                          // two lists of one table
    id(db) { id(db); }
    name(db) { text(db); }
    Sent(db) { db.hasMany('CpMessage', 'sender_id'); }
    Received(db) { db.hasMany('CpMessage', 'receiver_id'); }
    Card(db) { db.hasOne('CpBadge', 'owner_id'); }      // not named after its table
}
class CpMessage {
    id(db) { id(db); }
    name(db) { text(db); }
    sender(db) { db.belongsTo('CpUser', 'sender_id').nullable(); }
    receiver(db) { db.belongsTo('CpUser', 'receiver_id').nullable(); }
}
class CpBadge {
    id(db) { id(db); }
    name(db) { text(db); }
    holder(db) { db.belongsTo('CpUser', 'owner_id').nullable(); }
}
class CpAnimal {
    id(db) { id(db); }
    name(db) { text(db); }
    Visits(db) { db.hasMany('CpVisit', 'animal_id'); }
}
class CpDog { barks(db) { db.integer().nullable(); } }
class CpVisit {
    id(db) { id(db); }
    name(db) { text(db); }
    patient(db) { db.belongsTo('CpAnimal', 'animal_id').nullable(); }
}
class CpFile { id(db) { db.binary().primary(); } name(db) { text(db); } }
class CpPage {
    id(db) { id(db); }
    file_id(db) { db.binary().nullable(); }
    CpFile(db) { db.belongsTo('CpFile', 'file_id').nullable(); }
}

class CpTeam {
    id(db) { id(db); }
    name(db) { text(db); }
    slug(db) { text(db); }
    Members(db) { db.hasMany('CpMember', 'team_id'); }
    beforeSave() {
        note(`before(${this.__state})`, this);
        this.slug = String(this.name).toLowerCase();
        if (this.name === 'refused') throw new Error('the hook refuses this row');
    }
    afterSave() { note(this.id ? 'after' : 'after, without a key', this); }
    beforeDelete() { note('beforeDelete', this); }
    afterDelete() { note('afterDelete', this); }
}
class CpMember {
    id(db) { id(db); }
    name(db) { text(db); }
    secret(db) { text(db); }
    team(db) { db.belongsTo('CpTeam', 'team_id').nullable(); }
    CpSkill(db) { db.manyToMany('CpSkill'); }
    beforeSave() {
        note(`before(${this.__state})`, this);
        if (this.__dirtyFields.includes('secret')) this.secret = `hashed:${this.secret}`;
        if (this.name === 'moves') this.team = named(CpTeam, 'From The Hook');
        if (this.name === 'comes with a skill' && !this.CpSkill) this.CpSkill = [named(CpSkill, 'cooking')];
    }
    afterSave() { note('after', this); }
}
class CpSkill {
    id(db) { id(db); }
    name(db) { text(db); }
    beforeSave() { note(`before(${this.__state})`, this); }
    afterSave() { note('after', this); }
}

const named = (Cls, name, more = {}) => Object.assign(new Cls(), { name }, more);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-changed-parents-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

const MODELS = [CpParent, CpChild, CpDeclared, CpSame, CpCode, CpUse, CpUser, CpMessage, CpBadge, CpAnimal, CpVisit, CpFile, CpPage, CpTeam, CpMember, CpSkill];

/** A context on empty tables, with the parents `one` and `two`. */
async function fresh(eng, prefix = '') {
    const master = `changedparents_${eng.name}`;
    const ctxName = `ChangedParentsCtx${prefix}_${eng.name}`;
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
            for (const model of MODELS) this.dbset(model);
            this.dbset(CpDog, { extends: CpAnimal });
        }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const t = (n) => q(prefix + n);
    const key = `${q('id')} ${{ sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT', mysql: 'INT AUTO_INCREMENT PRIMARY KEY', postgres: 'SERIAL PRIMARY KEY' }[eng.name]}`;
    const bytes = { sqlite: 'BLOB', mysql: 'VARBINARY(16)', postgres: 'BYTEA' }[eng.name];
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    const varchar = (n) => `${q(n)} VARCHAR(100) NULL`;
    const integer = (n) => `${q(n)} INTEGER NULL`;
    const tables = {
        CpParent: [key, varchar('name')],
        CpChild: [key, varchar('name'), integer('parent_id')],
        CpDeclared: [key, varchar('name'), integer('parent_id')],
        CpSame: [key, varchar('name'), integer('parent_id')],
        CpCode: [`${q('code')} VARCHAR(100) PRIMARY KEY`, varchar('name')],
        CpUse: [key, varchar('name'), varchar('code_code')],
        CpUser: [key, varchar('name')],
        CpMessage: [key, varchar('name'), integer('sender_id'), integer('receiver_id')],
        CpBadge: [key, varchar('name'), integer('owner_id')],
        CpAnimal: [key, varchar('name'), integer('barks'), varchar('discriminator')],
        CpVisit: [key, varchar('name'), integer('animal_id')],
        CpFile: [`${q('id')} ${bytes} PRIMARY KEY`, varchar('name')],
        CpPage: [key, `${q('file_id')} ${bytes} NULL`],
        CpTeam: [key, varchar('name'), varchar('slug')],
        CpMember: [key, varchar('name'), varchar('secret'), integer('team_id')],
        CpSkill: [key, varchar('name')],
        CpMemberCpSkill: [key, integer('cpmember_id'), integer('cpskill_id')],
    };
    for (const [table, columns] of Object.entries(tables)) {
        await run(`DROP TABLE IF EXISTS ${t(table)}`);
        await run(`CREATE TABLE ${t(table)} (${columns.join(', ')})`);
    }
    await run(`INSERT INTO ${t('CpParent')} (${q('name')}) VALUES ('one'), ('two')`);
    ctx.run = (s) => run(s.replace(/\[(\w+)\]/g, (_, n) => (tables[n] ? t(n) : q(n))));
    /** The rows as the table holds them. */
    ctx.stored = async (table) => {
        const sql = `SELECT * FROM ${t(table)} ORDER BY 1`;
        return eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(sql).all() : ctx.query(sql);
    };
    ctx.names = async (table) => (await ctx.stored(table)).map(r => r.name);
    /** `row > parent` for every row, by name. */
    ctx.links = async (table, column = 'parent_id', to = 'CpParent', toKey = 'id') => {
        const parents = new Map((await ctx.stored(to)).map(p => [p[toKey], p.name]));
        return (await ctx.stored(table)).map(r => `${r.name} > ${r[column] === null ? null : parents.get(r[column]) ?? `#${r[column]}, which is no row`}`);
    };
    ran = [];
    return ctx;
}

for (const eng of ENGINES) {
    const skip = eng.envVar && !process.env[eng.envVar] ? `${eng.envVar} not set` : false;
    const on = (name, fn, prefix = '') => test(`${eng.name}: ${name}`, { skip }, async () => {
        const ctx = await fresh(eng, prefix);
        try { await fn(ctx); } finally { await ctx.close?.(); }
    });

    // ── A saved row gets another parent ──────────────────────────────────

    const rowOf = {
        'a queried': async (ctx, Cls) => {
            await ctx.run(`INSERT INTO [${Cls.name}] ([name], [parent_id]) VALUES ('c', 1)`);
            return ctx[Cls.name].first();
        },
        'an added and saved': async (ctx, Cls) => {
            const row = named(Cls, 'c', { parent_id: 1 });
            ctx[Cls.name].add(row);
            await ctx.saveChanges();
            return row;
        },
        'a new() and saved': async (ctx, Cls) => {
            const row = ctx[Cls.name].new();
            row.name = 'c';
            row.parent_id = 1;
            await ctx.saveChanges();
            return row;
        },
    };
    const given = {
        'a key': [() => 2, 'two'],
        'null': [() => null, null],
        'a saved parent': [(ctx) => ctx.CpParent.findById(2), 'two'],
        'a new parent': [() => named(CpParent, 'new'), 'new'],
        'a new parent that was added': [(ctx) => { const p = named(CpParent, 'new'); ctx.CpParent.add(p); return p; }, 'new'],
        'a parent of new()': [(ctx) => { const p = ctx.CpParent.new(); p.name = 'new'; return p; }, 'new'],
        'a plain copy of a parent': [() => ({ id: 2, name: 'two' }), 'two'],
    };
    for (const [Cls, nav, how] of [[CpChild, 'mother', 'a navigation'], [CpDeclared, 'CpParent', 'a navigation and a declared foreign key'], [CpSame, 'parent_id', 'a belongsTo that is the foreign key']]) {
        for (const [kind, make] of Object.entries(rowOf)) {
            on(`${kind} row takes another parent (${how})`, async (ctx) => {
                for (const field of new Set(['parent_id', nav])) {
                    for (const [what, [value, name]] of Object.entries(given)) {
                        await ctx.run(`DELETE FROM [${Cls.name}]`);
                        await ctx.run("DELETE FROM [CpParent] WHERE [name] = 'new'");
                        const row = await make(ctx, Cls);
                        row[field] = await value(ctx);
                        await ctx.saveChanges();
                        const label = `.${field} = ${what}`;
                        assert.deepEqual(await ctx.links(Cls.name), [`c > ${name}`], label);
                        assert.deepEqual(await ctx.names('CpParent'), name === 'new' ? ['one', 'two', 'new'] : ['one', 'two'], label);
                        const [stored] = await ctx.stored(Cls.name);
                        if (field !== nav || nav === 'mother') {
                            const key = row.parent_id && typeof row.parent_id === 'object' ? row.parent_id.id : row.parent_id;
                            assert.equal(key, stored.parent_id, `${label}: the row knows its key`);
                        }
                        // Nothing is left to write, and the next edit is written alone.
                        assert.equal(row.__state, 'track', label);
                        row.name = 'd';
                        await ctx.saveChanges();
                        assert.deepEqual(await ctx.links(Cls.name), [`d > ${name}`], `${label}, then renamed`);
                    }
                }
            });
        }

        on(`what is given last is stored (${how})`, async (ctx) => {
            for (const make of Object.values(rowOf)) {
                await ctx.run(`DELETE FROM [${Cls.name}]`);
                const row = await make(ctx, Cls);
                row[nav] = named(CpParent, 'never saved');
                row.parent_id = 2;
                await ctx.saveChanges();
                assert.deepEqual(await ctx.links(Cls.name), ['c > two']);
                row.parent_id = 1;
                row[nav] = await ctx.CpParent.findById(2);
                await ctx.saveChanges();
                assert.deepEqual(await ctx.links(Cls.name), ['c > two']);
                row.parent_id = 2;
                row[nav] = null;
                await ctx.saveChanges();
                assert.deepEqual(await ctx.links(Cls.name), ['c > null']);
            }
            assert.deepEqual(await ctx.names('CpParent'), ['one', 'two']);
        });
    }

    on('one new parent given to several saved rows is saved once, after its own parent', async (ctx) => {
        await ctx.run("INSERT INTO [CpMember] ([name]) VALUES ('a'), ('b')");
        const [a, b] = await ctx.CpMember.orderBy(m => m.id).toList();
        const c = named(CpMember, 'c');
        ctx.CpMember.add(c);
        a.team = b.team = c.team = named(CpTeam, 'Team');
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpMember', 'team_id', 'CpTeam'), ['a > Team', 'b > Team', 'c > Team']);
        assert.deepEqual(await ctx.names('CpTeam'), ['Team']);
    });

    on('an edit does not write the foreign key, and a parent that was loaded is not a change', async (ctx) => {
        await ctx.run("INSERT INTO [CpDeclared] ([name], [parent_id]) VALUES ('c', 1)");
        const loaded = await ctx.CpDeclared.asSplitQuery().include('c => c.CpParent').first();
        assert.equal(loaded.CpParent.name, 'one');
        assert.deepEqual([loaded.__state, loaded.__dirtyFields], ['track', []]);
        await ctx.run('UPDATE [CpDeclared] SET [parent_id] = 2');
        loaded.name = 'renamed';
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpDeclared'), ['renamed > two']);
        loaded.CpParent = await ctx.CpParent.findById(2);
        loaded.name = 'again';
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpDeclared'), ['again > two']);
    });

    on('what is no parent is refused at once, and the row stays as it was', async (ctx) => {
        for (const kind of ['a queried', 'an added and saved']) {
            await ctx.run('DELETE FROM [CpChild]');
            const row = await rowOf[kind](ctx, CpChild);
            for (const field of ['parent_id', 'mother']) {
                const read = ctx.CpParent.first();
                assert.throws(() => { row[field] = read; }, /CpChild\.mother contains a Promise.*await/, field);
                await read;
                assert.throws(() => { row[field] = [named(CpParent, 'x')]; }, /CpChild\.mother must be a CpParent or its key, not an Array/, field);
                assert.throws(() => { row[field] = new Date(); }, /CpChild\.mother must be a CpParent or its key, not a Date/, field);
            }
            assert.equal(row.__state, 'track');
            await ctx.saveChanges();
            assert.deepEqual(await ctx.links('CpChild'), ['c > one']);
        }
    });

    on('a new parent without a key of its own stops the save', async (ctx) => {
        await ctx.run("INSERT INTO [CpUse] ([name]) VALUES ('u')");
        const use = await ctx.CpUse.first();
        use.theCode = named(CpCode, 'no code given');
        await assert.rejects(ctx.saveChanges());
        assert.deepEqual(await ctx.links('CpUse', 'code_code', 'CpCode', 'code'), ['u > null']);
        use.theCode.code = 'X1';
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpUse', 'code_code', 'CpCode', 'code'), ['u > no code given']);
    });

    on('a save that failed is tried again with the same new parent', async (ctx) => {
        await ctx.run('CREATE UNIQUE INDEX [ux_cpchild_name] ON [CpChild] ([name])');
        await ctx.run("INSERT INTO [CpChild] ([name], [parent_id]) VALUES ('taken', NULL), ('c', 1)");
        const row = (await ctx.CpChild.toList()).find(c => c.name === 'c');
        row.mother = named(CpParent, 'new');
        row.name = 'taken';
        await assert.rejects(ctx.saveChanges());
        assert.deepEqual(await ctx.names('CpParent'), ['one', 'two']);
        row.name = 'free';
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpChild'), ['taken > null', 'free > new']);
        assert.deepEqual(await ctx.names('CpParent'), ['one', 'two', 'new']);
    });

    on('a saved row loads the parent it was added with, and keeps an object it was given', async (ctx) => {
        const byKey = named(CpChild, 'by key', { parent_id: 2 });
        const parent = named(CpParent, 'new');
        const byObject = named(CpChild, 'by object', { mother: parent });
        ctx.CpChild.add(byKey);
        ctx.CpChild.add(byObject);
        await ctx.saveChanges();
        assert.equal((await byKey.mother).name, 'two');
        assert.equal(byObject.mother, parent);
        byKey.parent_id = 1;
        assert.equal((await byKey.mother).name, 'one');
    });

    on('attach() with a new foreign key stores it', async (ctx) => {
        await ctx.run("INSERT INTO [CpChild] ([name], [parent_id]) VALUES ('c', 1)");
        const row = await ctx.CpChild.first();
        ctx.entry(row).detach();
        ctx.attach(row, { parent_id: 2 });
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpChild'), ['c > two']);
    });

    on('a declared foreign key and its navigation are one column when the row is new', async (ctx) => {
        ctx.CpDeclared.add(named(CpDeclared, 'key', { parent_id: 1 }));
        ctx.CpDeclared.add(named(CpDeclared, 'object', { CpParent: named(CpParent, 'new') }));
        ctx.CpDeclared.add(named(CpDeclared, 'both', { parent_id: 1, CpParent: await ctx.CpParent.findById(2) }));
        const row = ctx.CpDeclared.new();
        row.name = 'new()';
        row.parent_id = await ctx.CpParent.findById(2);
        await ctx.saveChanges();
        assert.deepEqual((await ctx.links('CpDeclared')).sort(), ['both > two', 'key > one', 'new() > two', 'object > new']);
        await ctx.CpDeclared.insert({ name: 'insert()', parent_id: 2 });
        assert.equal((await ctx.links('CpDeclared')).at(-1), 'insert() > two');
    });

    on('a binary key is a key, not a parent', async (ctx) => {
        const key = Buffer.from('0123456789abcdef');
        ctx.CpFile.add(named(CpFile, 'file', { id: key }));
        ctx.CpPage.add(Object.assign(new CpPage(), { file_id: key }));
        await ctx.saveChanges();
        const [page] = await ctx.stored('CpPage');
        assert.equal(Buffer.from(page.file_id).toString(), key.toString());
        const row = await ctx.CpPage.first();
        row.file_id = Buffer.from('fedcba9876543210');
        await ctx.saveChanges();
        assert.equal(Buffer.from((await ctx.stored('CpPage'))[0].file_id).toString(), 'fedcba9876543210');
    });

    // ── A parent's list ──────────────────────────────────────────────────

    for (const [what, prefix] of [['', ''], [', with a table prefix', 'px_']]) {
        on(`a parent's list links rows whose belongsTo has another name${what}`, async (ctx) => {
            const child = named(CpChild, 'instance');
            const parent = named(CpParent, 'p', { Kids: [{ name: 'literal' }, child] });
            ctx[`${prefix}CpParent`].add(parent);
            await ctx.saveChanges();
            assert.deepEqual(await ctx.links('CpChild'), ['literal > p', 'instance > p']);
            assert.equal((await parent.Kids).length, 2);
            // The child is a saved row now, like any other.
            assert.equal(child.parent_id, parent.id);
            child.name = 'edited';
            child.parent_id = 1;
            await ctx.saveChanges();
            assert.deepEqual(await ctx.links('CpChild'), ['literal > p', 'edited > one']);
        }, prefix);
    }

    on('a list links by the key its parent has, a text key too', async (ctx) => {
        ctx.CpCode.add(named(CpCode, 'code', { code: 'X1', Uses: [{ name: 'u' }, named(CpUse, 'v')] }));
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpUse', 'code_code', 'CpCode', 'code'), ['u > code', 'v > code']);
    });

    on('two lists of one table each use their own foreign key', async (ctx) => {
        const names = async (list) => (await list).map(m => m.name).sort();
        const links = async () => (await ctx.stored('CpMessage')).map(m => `${m.name}: ${m.sender_id} to ${m.receiver_id}`);
        ctx.CpUser.add(named(CpUser, 'ann', { Sent: [{ name: 's' }], Received: [{ name: 'r' }] }));
        await ctx.saveChanges();
        assert.deepEqual(await links(), ['s: 1 to null', 'r: null to 1']);
        const ann = await ctx.CpUser.first();
        assert.deepEqual([await names(ann.Sent), await names(ann.Received)], [['s'], ['r']]);
        const included = await ctx.CpUser.asSplitQuery().include('u => u.Sent').include('u => u.Received').first();
        assert.deepEqual([await names(included.Sent), await names(included.Received)], [['s'], ['r']]);
        const received = await ann.Received;
        received.add(named(CpMessage, 'later'));
        await ctx.saveChanges();
        assert.deepEqual(await links(), ['s: 1 to null', 'r: null to 1', 'later: null to 1']);
        received.remove(received.find(m => m.name === 'r'));
        await ctx.saveChanges();
        assert.deepEqual(await links(), ['s: 1 to null', 'r: null to null', 'later: null to 1']);
    });

    on('a hasOne that is not named after its table is saved with its owner', async (ctx) => {
        ctx.CpUser.add(named(CpUser, 'ann', { Card: { name: 'gold' } }));
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpBadge', 'owner_id', 'CpUser'), ['gold > ann']);
        assert.equal((await (await ctx.CpUser.first()).Card).name, 'gold');
    });

    on('a row of a derived entity has a list too', async (ctx) => {
        ctx.CpDog.add(named(CpDog, 'rex', { barks: 1, Visits: [{ name: 'checkup' }] }));
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpVisit', 'animal_id', 'CpAnimal'), ['checkup > rex']);
    });

    // ── Hooks ────────────────────────────────────────────────────────────

    on('hooks run once for a new row, whichever way it was made, and what they set is stored', async (ctx) => {
        const makers = {
            'add(instance)': () => ctx.CpTeam.add(named(CpTeam, 'T')),
            'add(object)': () => ctx.CpTeam.add({ name: 'T' }),
            'new()': () => { ctx.CpTeam.new().name = 'T'; },
            'insert()': () => ctx.CpTeam.insert({ name: 'T' }),
            'the new parent of a row': () => ctx.CpMember.add(named(CpMember, 'm', { team: named(CpTeam, 'T') })),
            'the new parent of a saved row': async () => { (await ctx.CpMember.first()).team = named(CpTeam, 'T'); },
        };
        for (const [how, make] of Object.entries(makers)) {
            await ctx.run('DELETE FROM [CpTeam]');
            ran = [];
            await make();
            await ctx.saveChanges();
            assert.deepEqual(ran.filter(r => r.endsWith(' T')), ['before(insert) T', 'after T'], how);
            assert.deepEqual((await ctx.stored('CpTeam')).map(t => t.slug), ['t'], how);
        }
    });

    on('several new rows: every hook runs before the first row is written', async (ctx) => {
        for (const name of ['A', 'B', 'C']) ctx.CpTeam.add(named(CpTeam, name));
        await ctx.saveChanges();
        assert.deepEqual(ran, ['before(insert) A', 'before(insert) B', 'before(insert) C', 'after A', 'after B', 'after C']);
        assert.deepEqual((await ctx.stored('CpTeam')).map(t => t.slug), ['a', 'b', 'c']);
    });

    on('hooks run for the rows a new row carries', async (ctx) => {
        const cook = named(CpMember, 'cook', { secret: 'pw', CpSkill: [named(CpSkill, 'baking')] });
        ctx.CpTeam.add(named(CpTeam, 'Kitchen', { Members: [cook, { name: 'comes with a skill' }] }));
        await ctx.saveChanges();
        assert.deepEqual([...ran].sort(), [
            'after Kitchen', 'after baking', 'after comes with a skill', 'after cook', 'after cooking',
            'before(insert) Kitchen', 'before(insert) baking', 'before(insert) comes with a skill', 'before(insert) cook', 'before(insert) cooking',
        ]);
        assert.deepEqual(await ctx.links('CpMember', 'team_id', 'CpTeam'), ['cook > Kitchen', 'comes with a skill > Kitchen']);
        assert.deepEqual((await ctx.stored('CpMember')).map(m => m.secret), ['hashed:pw', null]);
        assert.equal((await ctx.stored('CpMemberCpSkill')).length, 2);
        ran = [];
        cook.name = 'chef';
        await ctx.saveChanges();
        assert.deepEqual(ran, ['before(modified) chef', 'after chef']);
        assert.deepEqual((await ctx.stored('CpMember')).map(m => m.secret), ['hashed:pw', null], 'hashed once');
    });

    on('a hook sees the fields a new row was given, and the ones that changed later', async (ctx) => {
        for (const make of [
            () => { const m = named(CpMember, 'm', { secret: 'pw' }); ctx.CpMember.add(m); return m; },
            () => ctx.CpMember.add({ name: 'm', secret: 'pw' }),
            () => { const m = ctx.CpMember.new(); m.name = 'm'; m.secret = 'pw'; return m; },
        ]) {
            await ctx.run('DELETE FROM [CpMember]');
            make();
            await ctx.saveChanges();
            const secret = async () => (await ctx.stored('CpMember'))[0].secret;
            assert.equal(await secret(), 'hashed:pw');
            const saved = await ctx.CpMember.first();
            saved.name = 'n';
            await ctx.saveChanges();
            assert.equal(await secret(), 'hashed:pw');
            saved.secret = 'other';
            await ctx.saveChanges();
            assert.equal(await secret(), 'hashed:other');
        }
        await ctx.run('DELETE FROM [CpMember]');
        await ctx.CpMember.insert({ name: 'm', secret: 'pw' });
        assert.equal((await ctx.stored('CpMember'))[0].secret, 'hashed:pw');
    });

    on('an added row runs its hooks when it is edited and removed', async (ctx) => {
        const team = named(CpTeam, 'T');
        ctx.CpTeam.add(team);
        await ctx.saveChanges();
        ran = [];
        team.name = 'Renamed';
        await ctx.saveChanges();
        assert.equal((await ctx.stored('CpTeam'))[0].slug, 'renamed');
        ctx.CpTeam.remove(team);
        await ctx.saveChanges();
        assert.deepEqual(ran, ['before(modified) Renamed', 'after Renamed', 'beforeDelete Renamed', 'afterDelete Renamed']);
        assert.deepEqual(await ctx.stored('CpTeam'), []);
    });

    on('a hook that writes a column is not a change for the next save', async (ctx) => {
        await ctx.run("INSERT INTO [CpTeam] ([name]) VALUES ('queried')");
        const queried = await ctx.CpTeam.first();
        const added = named(CpTeam, 'Added');
        ctx.CpTeam.add(added);
        await ctx.saveChanges();
        queried.name = 'Edited';
        added.name = 'Edited too';
        await ctx.saveChanges();
        assert.deepEqual((await ctx.stored('CpTeam')).map(t => t.slug), ['edited', 'edited too']);
        ran = [];
        await ctx.saveChanges();
        assert.deepEqual([queried.__state, added.__state, ran], ['track', 'track', []]);
    });

    on('a hook gives a saved row a new parent', async (ctx) => {
        await ctx.run("INSERT INTO [CpMember] ([name]) VALUES ('m')");
        const member = await ctx.CpMember.first();
        member.name = 'moves';
        await ctx.saveChanges();
        assert.deepEqual(await ctx.links('CpMember', 'team_id', 'CpTeam'), ['moves > From The Hook']);
        assert.deepEqual(ran, ['before(modified) moves', 'before(insert) From The Hook', 'after From The Hook', 'after moves']);
        assert.equal((await ctx.stored('CpTeam'))[0].slug, 'from the hook');
    });

    on('a hook that throws stops the whole save, and the rows can be saved later', async (ctx) => {
        const team = named(CpTeam, 'refused');
        ctx.CpMember.add(named(CpMember, 'm'));
        ctx.CpTeam.add(team);
        await assert.rejects(ctx.saveChanges(), /the hook refuses this row/);
        assert.deepEqual([await ctx.stored('CpTeam'), await ctx.stored('CpMember')], [[], []]);
        team.name = 'Fine';
        await ctx.saveChanges();
        assert.deepEqual([await ctx.names('CpTeam'), await ctx.names('CpMember')], [['Fine'], ['m']]);
    });

    on('a long list is saved in one go, each hook once', async (ctx) => {
        const Members = Array.from({ length: 400 }, (_, i) => ({ name: `m${i}` }));
        ctx.CpTeam.add(named(CpTeam, 'Big', { Members }));
        await ctx.saveChanges();
        assert.equal((await ctx.stored('CpMember')).filter(m => m.team_id === 1).length, 400);
        assert.equal(new Set(ran).size, 802);
        assert.equal(ran.length, 802);
    });
}

/**
 * An edit made while the row's INSERT is under way is saved by the next save.
 *
 * Until 1.56.0 it was lost: the row was called clean when its INSERT came back,
 * with the edited value in memory and the first one in the database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class EdTeam {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    people(db) { db.hasMany('EdPerson', 'team_id'); }
}
class EdPerson {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    code(db) { db.string().nullable().set(v => (v == null ? v : `${v}!`)); }
    age(db) { db.integer().nullable(); }
    level(db) { db.integer().default(3); }
    created(db) { db.datetime().nullable(); }
    Team(db) { db.belongsTo('EdTeam', 'team_id').nullable(); }
}
class EdStamped {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    seen(db) { db.string().nullable(); }
    data(db) { db.owned(); }
    beforeSave() { this.seen = 'hook'; }
}

/** Runs `edit` when the first INSERT of `db` has been sent and before its answer reaches the save. */
function duringInsert(db, edit) {
    const engine = db._SQLEngine;
    const methods = ['insert', 'bulkInsert'];
    const kept = Object.fromEntries(methods.map(m => [m, engine[m]]));
    for (const m of methods) engine[m] = async function (...args) {
        for (const each of methods) engine[each] = kept[each];
        const result = await kept[m].apply(this, args);
        await edit();
        return result;
    };
}

for (const eng of engines('edit-during-insert')) {
    const start = () => eng.open([EdTeam, EdPerson]);
    const stored = async (Context, id = 1) => (await new Context().EdPerson.findById(id)).toObject({ includeRelationships: false });

    for (const how of ['new()', 'add()', 'several new()', 'several add()']) test(`[${eng.name}] ${how}: an edit during the INSERT is saved`, eng.opts, async () => {
        const { db, Context } = await start();
        const many = how.startsWith('several');
        const make = (name) => {
            if (how.endsWith('new()')) return Object.assign(db.EdPerson.new(), { name, code: 'c' });
            const row = Object.assign(new EdPerson(), { name, code: 'c' });
            db.EdPerson.add(row);
            return row;
        };
        const rows = (many ? ['a', 'b', 'c'] : ['a']).map(make);
        const row = rows[rows.length - 1];
        duringInsert(db, () => { row.name = 'edited'; row.age = 9; row.code = 'd'; });
        await db.saveChanges();
        assert.equal(row.name, 'edited');
        assert.equal((await stored(Context, row.id)).name, rows.length > 1 ? 'c' : 'a', 'the INSERT was under way');
        await db.saveChanges();
        const now = await stored(Context, row.id);
        assert.equal(now.name, 'edited');
        assert.equal(now.age, 9);
        assert.equal(now.code, 'd!', 'its setter ran once');
        let sent = 0;
        db.on('command', () => { sent++; });
        await db.saveChanges();
        assert.equal(sent, 0, 'and nothing is left to save');
        for (const other of rows.slice(0, -1)) assert.equal((await stored(Context, other.id)).code, 'c!');
    });

    test(`[${eng.name}] row.save(): an edit during the INSERT is saved, also a second one to the same value as before`, eng.opts, async () => {
        const { db, Context } = await start();
        const row = Object.assign(db.EdPerson.new(), { name: 'a', age: 1 });
        duringInsert(db, () => { row.age = 2; });
        await row.save();
        await row.save();
        assert.equal((await stored(Context)).age, 2);
        row.age = 1;
        await row.save();
        assert.equal((await stored(Context)).age, 1);
    });

    test(`[${eng.name}] children saved with their parent, and a parent given during the INSERT`, eng.opts, async () => {
        const { db, Context } = await start();
        const team = Object.assign(new EdTeam(), { name: 't', people: [Object.assign(new EdPerson(), { name: 'child' })] });
        db.EdTeam.add(team);
        const child = team.people[0];
        duringInsert(db, () => { team.name = 'team edited'; child.name = 'child before its INSERT'; });
        await db.saveChanges();
        await db.saveChanges();
        assert.equal((await new Context().EdTeam.findById(1)).name, 'team edited');
        assert.equal((await stored(Context)).name, 'child before its INSERT');

        const single = Object.assign(db.EdPerson.new(), { name: 'single' });
        const saved = await db.EdTeam.findById(1);
        duringInsert(db, () => { single.team_id = saved.id; });
        await db.saveChanges();
        await db.saveChanges();
        assert.equal((await new Context().EdPerson.findById(single.id)).team_id, 1);
    });

    test(`[${eng.name}] a parent that is new, a value inside a JSON column, a default and a delete during the INSERT`, eng.opts, async () => {
        const { db, Context } = await eng.open([EdTeam, EdPerson, EdStamped]);
        for (const how of ['new', 'add']) {
            const make = (Model, set, values) => { const row = how === 'new' ? set.new() : new Model(); Object.assign(row, values); if (how === 'add') set.add(row); return row; };
            const person = make(EdPerson, db.EdPerson, { name: how });
            duringInsert(db, () => { person.Team = Object.assign(new EdTeam(), { name: `team of ${how}` }); person.level = 8; });
            await db.saveChanges();
            await db.saveChanges();
            const read = await new Context().EdPerson.findById(person.id);
            assert.equal((await read.Team).name, `team of ${how}`);
            assert.equal(read.level, 8);

            const stamped = make(EdStamped, db.EdStamped, { name: 's', data: { list: [1] } });
            duringInsert(db, () => { stamped.data.list.push(2); });
            await db.saveChanges();
            await db.saveChanges();
            assert.deepEqual((await new Context().EdStamped.findById(stamped.id)).data, { list: [1, 2] });

            const gone = make(EdPerson, db.EdPerson, { name: 'gone' });
            duringInsert(db, () => { db.EdPerson.remove(gone); });
            await db.saveChanges();
            await db.saveChanges();
            assert.equal(await new Context().EdPerson.count("p => p.name"), how === 'new' ? 1 : 2);
        }
    });

    test(`[${eng.name}] an edit after the INSERT, before the save has ended`, eng.opts, async () => {
        const { db, Context } = await start();
        const rows = [Object.assign(db.EdPerson.new(), { name: 'a' }), Object.assign(new EdPerson(), { name: 'b', code: 'c' })];
        db.EdPerson.add(rows[1]);
        const engine = db._SQLEngine;
        const end = engine.endTransaction;
        engine.endTransaction = async function (...args) { engine.endTransaction = end; for (const row of rows) row.code = 'late'; return end.apply(this, args); };
        await db.saveChanges();
        await db.saveChanges();
        for (const row of rows) assert.equal((await stored(Context, row.id)).code, 'late!');
    });

    test(`[${eng.name}] a row nobody edited is clean after its INSERT, whatever the class made of its values`, eng.opts, async () => {
        const { db } = await eng.open([EdTeam, EdPerson, EdStamped]);
        const at = new Date('2026-01-02T03:04:05.000Z');
        db.EdPerson.add(Object.assign(new EdPerson(), { name: 'x', code: 'c', created: at }));
        Object.assign(db.EdPerson.new(), { name: 'y', code: 'c', created: at, age: '7' });
        db.EdStamped.add(Object.assign(new EdStamped(), { name: 's' }));
        Object.assign(db.EdStamped.new(), { name: 's' });
        await db.saveChanges();
        let sent = 0;
        db.on('command', () => { sent++; });
        await db.saveChanges();
        assert.equal(sent, 0);
        assert.equal(db.changeTracker?.hasChanges?.() ?? db.hasChanges?.() ?? false, false);
    });
}

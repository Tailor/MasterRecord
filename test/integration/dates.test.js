/**
 * A Date has one stored form on every engine and every way in: ISO 8601 text in
 * UTC (Entity/dates.js).
 *
 * Until 1.54.1 a Date on a new row was saved as NULL, without an error; an
 * update stored local time with an offset on PostgreSQL and without one on
 * MySQL; a condition compared with that; and on PostgreSQL a new row whose
 * `created_at` is datetime() could not be saved without a value.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

const AT = new Date('2026-07-01T08:00:00.123Z');
const LATER = new Date('2026-07-01T23:30:00.000Z');
const ISO = AT.toISOString();

class DtEvent {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    day(db) { db.date().nullable(); }
    at(db) { db.datetime().nullable(); }
    stamp(db) { db.timestamp().nullable(); }
    clock(db) { db.time().nullable(); }
    note(db) { db.string().nullable(); }
    body(db) { db.text().nullable(); }
    ms(db) { db.bigint().nullable(); }
    seats(db) { db.integer().nullable(); }
}
class DtMade {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    created_at(db) { db.datetime(); }
    updated_at(db) { db.timestamp(); }
}

const GIVEN = { day: AT, at: AT, stamp: AT, clock: AT, note: AT, body: AT, ms: AT };
const STORED = { day: ISO, at: ISO, stamp: ISO, clock: ISO, note: ISO, body: ISO, ms: AT.getTime() };
const stored = async (db, id) => {
    const row = await db.DtEvent.asNoTracking().findById(id);
    return { ...Object.fromEntries(Object.keys(STORED).map(k => [k, row[k]])), ms: Number(row.ms) };
};

for (const eng of engines('dates')) {
    test(`[${eng.name}] a Date is stored as ISO text, whichever way the row is written`, eng.opts, async () => {
        const { db } = await eng.open([DtEvent, DtMade]);

        const made = db.DtEvent.new();
        Object.assign(made, { name: 'new', ...GIVEN });
        await made.save();
        assert.deepEqual(await stored(db, made.id), STORED, 'new() and save()');

        const instance = Object.assign(new DtEvent(), { name: 'add', ...GIVEN });
        db.DtEvent.add(instance);
        await db.saveChanges();
        assert.deepEqual(await stored(db, instance.id), STORED, 'add()');

        const [first, second] = await db.DtEvent.insert([{ name: 'insert 1', ...GIVEN }, { name: 'insert 2', ...GIVEN }]);
        assert.deepEqual(await stored(db, first.id), STORED, 'insert()');
        assert.deepEqual(await stored(db, second.id), STORED, 'insert() of several rows');

        const bare = await db.DtEvent.insert({ name: 'bare' });
        const row = await db.DtEvent.findById(bare.id);
        Object.assign(row, GIVEN);
        await row.save();
        assert.deepEqual(await stored(db, bare.id), STORED, 'an update');

        await db.DtEvent.where('e => e.name == $$', 'bare').executeUpdate({ at: LATER });
        assert.equal((await db.DtEvent.asNoTracking().findById(bare.id)).at, LATER.toISOString(), 'executeUpdate()');

        await db.bulkUpdate('DtEvent', [{ id: first.id, at: LATER }, { id: second.id, at: LATER }]);
        assert.equal((await db.DtEvent.asNoTracking().findById(second.id)).at, LATER.toISOString(), 'bulkUpdate()');

        await db.DtEvent.upsert({ id: first.id, name: 'upsert', at: AT }, { on: ['id'] });
        assert.equal((await db.DtEvent.asNoTracking().findById(first.id)).at, ISO, 'upsert()');
    });

    test(`[${eng.name}] a condition with a Date finds and sorts by time`, eng.opts, async () => {
        const { db } = await eng.open([DtEvent]);
        await db.DtEvent.insert([{ name: 'late', at: LATER }, { name: 'early', at: AT }, { name: 'none' }]);
        const names = async (query) => (await query.orderBy('e => e.at').asNoTracking().toList()).map(e => e.name);
        const noon = new Date('2026-07-01T12:00:00Z');
        assert.deepEqual(await names(db.DtEvent.where('e => e.at < $$', noon)), ['early']);
        assert.deepEqual(await names(db.DtEvent.where('e => e.at >= $$', AT)), ['early', 'late']);
        assert.deepEqual(await names(db.DtEvent.where('e => e.at == $$', AT)), ['early']);
        assert.deepEqual(await names(db.DtEvent.where('e => $$.includes(e.at)', [AT, noon])), ['early']);
        assert.throws(() => db.DtEvent.where('e => e.at < $$', new Date('nonsense')), /holds no time/);
    });

    test(`[${eng.name}] text is stored as it was given, by an insert and an update`, eng.opts, async () => {
        const { db } = await eng.open([DtEvent]);
        for (const text of ['2026-07-01', '2026-07-01T08:00:00.000Z', '2026-07-01T08:00:00+02:00', '2026-07-01 08:00:00']) {
            const row = await db.DtEvent.insert({ name: 'text', at: text });
            assert.equal((await db.DtEvent.asNoTracking().findById(row.id)).at, text);
            await db.DtEvent.where('e => e.id == $$', row.id).executeUpdate({ stamp: text });
            const loaded = await db.DtEvent.findById(row.id);
            assert.equal(loaded.stamp, text);
            loaded.day = text;
            await loaded.save();
            assert.equal((await db.DtEvent.asNoTracking().findById(row.id)).day, text);
        }
    });

    test(`[${eng.name}] a column that holds no date refuses one, and a Date without a time is refused`, eng.opts, async () => {
        const { db } = await eng.open([DtEvent]);
        await assert.rejects(() => db.DtEvent.insert({ name: 'x', seats: AT }), /DtEvent\.seats: Expected integer, got a Date/);
        await assert.rejects(() => db.DtEvent.insert({ name: 'x', at: new Date('nonsense') }), /DtEvent\.at: it holds no time/);
        db.clearChangeTracker();
        assert.equal(await db.DtEvent.count(), 0);
    });

    test(`[${eng.name}] created_at and updated_at that are datetime() fill themselves`, eng.opts, async () => {
        const { db } = await eng.open([DtMade]);
        const before = Date.now();
        const row = db.DtMade.new();
        row.name = 'new';
        await row.save();
        await db.DtMade.insert({ name: 'insert' });
        for (const made of await db.DtMade.asNoTracking().toList()) {
            for (const text of [made.created_at, made.updated_at]) {
                // Milliseconds as text on SQLite and MySQL, ISO text on PostgreSQL.
                const time = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
                assert.ok(time >= before && time <= Date.now(), `${made.name}: ${text}`);
            }
        }
        const given = await db.DtMade.insert({ name: 'given', created_at: AT });
        assert.equal((await db.DtMade.asNoTracking().findById(given.id)).created_at, ISO);
    });
}

for (const eng of engines('dates-pg').filter(e => e.name === 'postgres')) {
    test('[postgres] a number of milliseconds is stored as ISO text, by an insert and an update', eng.opts, async () => {
        const { db } = await eng.open([DtEvent]);
        const { id } = await db.DtEvent.insert({ name: 'ms', at: AT.getTime() });
        const row = await db.DtEvent.findById(id);
        row.stamp = AT.getTime();
        await row.save();
        await db.DtEvent.where('e => e.id == $$', row.id).executeUpdate({ day: AT.getTime() });
        const { at, stamp, day } = await db.DtEvent.asNoTracking().findById(row.id);
        assert.deepEqual({ at, stamp, day }, { at: ISO, stamp: ISO, day: ISO });
        await assert.rejects(() => db.DtEvent.insert({ name: 'x', at: 'soon' }), /DtEvent\.at' must be a valid date, got: soon/);
        db.clearChangeTracker();
    });
}

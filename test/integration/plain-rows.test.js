/**
 * Plain rows: a select() projection under asNoTracking(), and toObjectList(),
 * map driver rows straight to plain objects — no entity, no change tracking.
 *
 * The outputs must be exactly what the entity path gave (the same values, the
 * same types, the same keys in the same order), for every column type, on
 * every engine. The reference here is the entity path itself: a tracked query
 * still builds entities, and `{ ...entity }` / `entity.toObject()` is what the
 * old no-tracking projection / toObjectList() returned.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL /
 * MR_TEST_PG_URL are set (see engineTargets.js). The timing test (SQLite)
 * reads 20,000 ids through select() and compares it with groupBy().aggregate(),
 * which never built entities.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: context } = await import('../../context.js');

after(() => context.closeAll());

class PrTeam {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}

class PrItem {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    body(db) { db.text().nullable(); }
    qty(db) { db.integer().nullable(); }
    big(db) { db.bigint().nullable(); }
    ratio(db) { db.float().nullable(); }
    price(db) { db.decimal().nullable(); }
    flag(db) { db.boolean().nullable(); }
    active(db) { db.boolean().default(true); }
    born(db) { db.date().nullable(); }
    at(db) { db.datetime().nullable(); }
    meta(db) { db.json().nullable(); }
    uid(db) { db.uuid().nullable(); }
    tags(db) { db.string().nullable(); db.transform({ toDatabase: v => JSON.stringify(v), fromDatabase: v => (v == null ? v : JSON.parse(v)) }); }
    shout(db) { db.string().nullable(); db.get(v => (v == null ? v : String(v).toUpperCase())); }
    PrTeam(db) { db.belongsTo('PrTeam', 'team_id').nullable().lazyLoadingOff(); }
    beforeSave() { /* a hook: not data */ }
}

const COLUMNS = ['id', 'name', 'body', 'qty', 'big', 'ratio', 'price', 'flag', 'active', 'born', 'at', 'meta', 'uid', 'tags', 'shout', 'team_id'];

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-plainrows-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));

const ENGINES = [
    { name: 'sqlite', envVar: null, target: { type: 'better-sqlite3', connection: path.join(root, 'sqlite') + path.sep } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: mysqlTarget() },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: postgresTarget() },
];

async function seeded(eng) {
    const master = `plainrows_${eng.name}`;
    const ctxName = `PlainRowsCtx_${eng.name}`;
    const envDir = path.join(root, master, 'config', 'environments');
    fs.mkdirSync(envDir, { recursive: true });
    if (eng.name === 'sqlite') fs.mkdirSync(eng.target.connection, { recursive: true });
    fs.writeFileSync(path.join(envDir, `env.${master}.json`), JSON.stringify({ [ctxName]: eng.target }), { mode: 0o600 });
    process.env.master = master;
    const Cls = { [ctxName]: class extends context {
        constructor() { super(); this.env(envDir); this.dbset(PrTeam); this.dbset(PrItem); }
    } }[ctxName];
    const ctx = new Cls();
    if (ctx._ensureReady) await ctx._ensureReady();
    const q = eng.name === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
    const run = async (s) => (eng.name === 'sqlite' ? ctx._SQLEngine.db.prepare(s).run() : ctx.query(s));
    const T = {
        sqlite: { pk: 'INTEGER PRIMARY KEY AUTOINCREMENT', int: 'INTEGER', big: 'INTEGER', float: 'REAL', dec: 'NUMERIC', bool: 'INTEGER', date: 'TEXT', dt: 'TEXT', json: 'TEXT', uuid: 'TEXT', t: '1', f: '0' },
        mysql: { pk: 'INT AUTO_INCREMENT PRIMARY KEY', int: 'INT', big: 'BIGINT', float: 'DOUBLE', dec: 'DECIMAL(10,2)', bool: 'TINYINT(1)', date: 'DATE', dt: 'DATETIME', json: 'JSON', uuid: 'CHAR(36)', t: '1', f: '0' },
        postgres: { pk: 'SERIAL PRIMARY KEY', int: 'INTEGER', big: 'BIGINT', float: 'DOUBLE PRECISION', dec: 'NUMERIC(10,2)', bool: 'BOOLEAN', date: 'DATE', dt: 'TIMESTAMP', json: 'JSONB', uuid: 'UUID', t: 'TRUE', f: 'FALSE' },
    }[eng.name];
    await run(`DROP TABLE IF EXISTS ${q('PrItem')}`);
    await run(`DROP TABLE IF EXISTS ${q('PrTeam')}`);
    await run(`CREATE TABLE ${q('PrTeam')} (${q('id')} ${T.pk}, ${q('name')} VARCHAR(50))`);
    await run(`CREATE TABLE ${q('PrItem')} (${q('id')} ${T.pk}, ${q('name')} VARCHAR(100) NOT NULL, ${q('body')} TEXT NULL, `
        + `${q('qty')} ${T.int} NULL, ${q('big')} ${T.big} NULL, ${q('ratio')} ${T.float} NULL, ${q('price')} ${T.dec} NULL, `
        + `${q('flag')} ${T.bool} NULL, ${q('active')} ${T.bool} NULL, ${q('born')} ${T.date} NULL, ${q('at')} ${T.dt} NULL, `
        + `${q('meta')} ${T.json} NULL, ${q('uid')} ${T.uuid} NULL, ${q('tags')} TEXT NULL, ${q('shout')} VARCHAR(100) NULL, ${q('team_id')} ${T.int} NULL)`);
    await run(`INSERT INTO ${q('PrTeam')} (${q('name')}) VALUES ('red')`);
    const cols = COLUMNS.slice(1).map(q).join(', ');
    await run(`INSERT INTO ${q('PrItem')} (${cols}) VALUES ('full', 'a body', 42, 9007199254740993, 0.1, 12.50, ${T.t}, ${T.f}, `
        + `'2024-02-29', '2024-02-29 13:14:15', '{"a":1,"b":[true,null]}', '6f1c2b1e-8a1f-4c55-9b0e-1d2c3b4a5f60', '["x","y"]', 'quiet', 1)`);
    await run(`INSERT INTO ${q('PrItem')} (${q('name')}) VALUES ('empty')`);
    await run(`INSERT INTO ${q('PrItem')} (${q('name')}, ${q('flag')}, ${q('active')}, ${q('qty')}, ${q('ratio')}) VALUES ('zeros', ${T.f}, ${T.t}, 0, -2.5)`);
    return ctx;
}

const spread = (rows) => rows.map(e => ({ ...e }));
const objects = (rows, options) => rows.map(e => e.toObject(options));
// toObject() also copied lifecycle-hook functions (beforeSave) into the
// "plain" object; toObjectList() no longer does. Everything else is equal.
const withoutHooks = (list) => list.map(o => { const { beforeSave: _hook, ...rest } = o; return rest; });

for (const eng of ENGINES) {
    const skip = eng.target ? false : `set ${eng.envVar} to run`;

    test(`${eng.name}: asNoTracking().select().toList() returns the entity path's values as plain rows`, { skip }, async () => {
        const ctx = await seeded(eng);
        const all = `r => [${COLUMNS.map(c => `r.${c}`).join(', ')}]`;
        for (const projection of [all, 'r => r.id', 'r => r.flag', 'r => [r.tags, r.shout]', 'r => [r.team_id, r.price, r.big]']) {
            const reference = spread(await ctx.PrItem.select(projection).orderBy('r => r.id').toList());   // tracked: entities
            const plain = await ctx.PrItem.asNoTracking().select(projection).orderBy('r => r.id').toList();
            assert.deepStrictEqual(plain, reference, projection);
            assert.equal(plain.length, 3);
            for (const row of plain) {
                assert.ok(Object.getPrototypeOf(row) === Object.prototype, 'a plain object');
                assert.equal(typeof row.toObject, 'undefined');
            }
            assert.equal(JSON.stringify(plain), JSON.stringify(reference));
        }
        // Spot-check the coercions the entity path applies.
        const [full, empty, zeros] = await ctx.PrItem.asNoTracking().select(all).orderBy('r => r.id').toList();
        assert.equal(full.flag, true);
        assert.equal(full.active, false);
        assert.deepEqual(full.tags, ['x', 'y']);
        assert.equal(full.shout, 'QUIET');
        assert.equal(empty.flag, null);
        assert.equal(empty.tags, null);
        assert.equal(zeros.flag, false);
        assert.equal(zeros.qty, 0);
        // Filters, ordering and paging still apply; nothing is tracked.
        const before = ctx.__trackedEntitiesMap.size;
        const page = await ctx.PrItem.asNoTracking().where('r => r.qty == $$', 0).select('r => r.name').toList();
        assert.deepEqual(page, [{ name: 'zeros' }]);
        assert.equal(ctx.__trackedEntitiesMap.size, before);
        assert.deepEqual(await ctx.PrItem.orderBy('r => r.id').pluck('name'), ['full', 'empty', 'zeros']);
    });

    test(`${eng.name}: toObjectList() equals entity.toObject() for every column type`, { skip }, async () => {
        const ctx = await seeded(eng);
        const reference = withoutHooks(objects(await ctx.PrItem.orderBy('r => r.id').toList()));
        const list = await ctx.PrItem.orderBy('r => r.id').toObjectList();
        assert.deepStrictEqual(list, reference);
        assert.equal(JSON.stringify(list), JSON.stringify(reference));
        assert.ok(!('beforeSave' in list[0]));
        assert.ok(!('team_id' in list[0]), 'toObject() never carried the undeclared FK column');

        // A projection: declared fields the query did not select are undefined, as before.
        const p = 'r => [r.id, r.flag, r.tags]';
        const projected = await ctx.PrItem.select(p).orderBy('r => r.id').toObjectList();
        assert.deepStrictEqual(projected, withoutHooks(objects(await ctx.PrItem.select(p).orderBy('r => r.id').toList())));
        assert.deepEqual(Object.keys(projected[0]), Object.keys(reference[0]));
        assert.equal(projected[0].name, undefined);

        // With options, and cached twice. (The query cache is process-wide and
        // keyed by SQL, not by database: start it empty for this engine.)
        ctx._queryCache.clear();
        assert.deepStrictEqual(await ctx.PrItem.orderBy('r => r.id').toObjectList({ includeRelationships: false }), reference);
        const c1 = await ctx.PrItem.cache().orderBy('r => r.id').toObjectList();
        const c2 = await ctx.PrItem.cache().orderBy('r => r.id').toObjectList();
        assert.deepStrictEqual(c1, reference);
        assert.deepStrictEqual(c2, reference);
        // A cached entity query does not hand its entities to toObjectList (or the other way round).
        const entities = await ctx.PrItem.cache().orderBy('r => r.id').toList();
        assert.equal(typeof entities[0].toObject, 'function');
        ctx._queryCache.clear();

        // include() keeps the entity path (navigations are loaded and converted).
        const withTeam = await ctx.PrItem.asSplitQuery().include('PrTeam').orderBy('r => r.id').toObjectList();
        const refTeam = withoutHooks(objects(await ctx.PrItem.asSplitQuery().include('PrTeam').orderBy('r => r.id').toList()));
        assert.deepStrictEqual(withoutHooks(withTeam), refTeam);
        assert.equal(withTeam[0].PrTeam.name, 'red');

        // Nothing went into the tracker.
        ctx.clearChangeTracker?.();
        const n = ctx.__trackedEntitiesMap.size;
        await ctx.PrItem.toObjectList();
        assert.equal(ctx.__trackedEntitiesMap.size, n);
        assert.deepEqual(await ctx.PrItem.where('r => r.id == $$', 999).toObjectList(), []);
    });
}

test('sqlite: 20,000 ids through select() read at the speed of the groupBy path', async (t) => {
    const ctx = await seeded(ENGINES[0]);
    const db = ctx._SQLEngine.db;
    db.prepare('DELETE FROM "PrItem"').run();
    const ins = db.prepare(`INSERT INTO "PrItem" (name, flag) VALUES (?, ?)`);
    db.transaction(() => { for (let i = 0; i < 20000; i++) ins.run(`n${i}`, i % 2); })();

    // Other programs can only make a round slower: the quickest of nine, taken in turns, says how fast each path is.
    const paths = [
        () => ctx.PrItem.groupBy('r => r.id').aggregate({ n: 'count' }),
        () => ctx.PrItem.asNoTracking().select('r => r.id').toList(),
        () => ctx.PrItem.asNoTracking().select('r => [r.id, r.flag]').toList(),
        () => ctx.PrItem.select('r => r.id').toObjectList(),
        () => ctx.PrItem.select('r => r.id').toList(),              // tracked: still builds entities
    ];
    const best = paths.map(() => Infinity);
    for (let round = 0; round < 9; round++) {
        for (const [i, path] of paths.entries()) {
            const t0 = performance.now();
            const rows = await path();
            best[i] = Math.min(best[i], performance.now() - t0);
            assert.equal(rows.length, 20000);
        }
    }
    const [groupBy, select, selectBool, objectList, entities] = best;
    ctx.clearChangeTracker?.();
    t.diagnostic(`20,000 rows (ms): groupBy ${groupBy.toFixed(1)}, asNoTracking select(id) ${select.toFixed(1)}, `
        + `select(id, flag) ${selectBool.toFixed(1)}, select(id).toObjectList ${objectList.toFixed(1)}, tracked select(id) entities ${entities.toFixed(1)}`);
    // select(id) is within ~2x of groupBy (measured ~0.5-1x), with slack for
    // a machine loaded by the parallel suite. toObjectList() fills all 15
    // declared fields of PrItem per row, so it gets a wider bound; both stay
    // far below the entity path they replace.
    assert.ok(select <= Math.max(groupBy * 3, groupBy + 10), `select ${select.toFixed(1)} ms vs groupBy ${groupBy.toFixed(1)} ms`);
    const wide = Math.max(groupBy * 4, groupBy + 25);
    assert.ok(selectBool <= wide, `select(id, flag) ${selectBool.toFixed(1)} ms vs groupBy ${groupBy.toFixed(1)} ms`);
    assert.ok(objectList <= wide, `toObjectList ${objectList.toFixed(1)} ms vs groupBy ${groupBy.toFixed(1)} ms`);
    for (const [label, ms] of [['select', select], ['select(id, flag)', selectBool], ['toObjectList', objectList]]) {
        assert.ok(ms * 4 <= entities, `${label} ${ms.toFixed(1)} ms vs entities ${entities.toFixed(1)} ms`);
    }
});

/**
 * What a cached query answers is what the database would have answered.
 *
 * Until 1.54.1 the cache gave the rows of another database or PostgreSQL schema
 * with a table of the same name, took 'ANN' for 'ann' and 'a  b' for 'a b', and
 * kept rows a transaction rolled back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class QcItem {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
}
const names = async (query) => (await query.toList()).map(i => i.name).sort();

for (const eng of engines('query-cache')) {
    test(`[${eng.name}] a second database with the same table gets its own rows`, eng.opts, async () => {
        const { db, config } = await eng.open([QcItem]);
        const second = `${config.database}_cache`;
        const settings = eng.name === 'mysql' ? { database: second } : eng.name === 'postgres' ? { searchPath: 'mr_cache' } : {};
        if (eng.name === 'mysql') await db.execute(`CREATE DATABASE IF NOT EXISTS ${eng.quote(second)}`);
        if (eng.name === 'postgres') await db.execute('CREATE SCHEMA IF NOT EXISTS mr_cache');
        try {
            const { db: other } = await eng.open([QcItem], { settings });
            await db.QcItem.insert({ name: 'here' });
            await other.QcItem.insert({ name: 'there' });
            for (const read of [(c) => names(c.QcItem.cache()), async (c) => (await c.QcItem.where('i => i.id == $$', 1).cache().single()).name]) {
                assert.equal(String(await read(db)), 'here');
                assert.equal(String(await read(other)), 'there');
                assert.equal(String(await read(db)), 'here');
            }
        } finally {
            if (eng.name === 'mysql') await db.execute(`DROP DATABASE ${eng.quote(second)}`);
            if (eng.name === 'postgres') await db.execute('DROP SCHEMA mr_cache CASCADE');
        }
    });

    test(`[${eng.name}] a cached query is answered from the cache until a save, for every context of the database`, eng.opts, async () => {
        const { db, Context } = await eng.open([QcItem]);
        await db.QcItem.insert({ name: 'one' });
        const read = () => names(db.QcItem.cache());
        assert.deepEqual(await read(), ['one']);
        // Raw SQL is not seen, so what the cache answers shows that it did.
        await db.execute(`INSERT INTO ${eng.quote('QcItem')} (${eng.quote('name')}) VALUES ('raw')`);
        assert.deepEqual(await read(), ['one']);
        assert.deepEqual(await names(new Context().QcItem.cache()), ['one']);
        const row = db.QcItem.new();
        row.name = 'two';
        await row.save();
        assert.deepEqual(await read(), ['one', 'raw', 'two']);
    });

    test(`[${eng.name}] a value written in the lambda keeps its letter case and spaces`, eng.opts, async () => {
        const { db } = await eng.open([QcItem]);
        await db.QcItem.insert([{ name: 'a b' }, { name: 'a  b' }]);
        assert.deepEqual(await names(db.QcItem.where("i => i.name == 'a b'").cache()), ['a b']);
        assert.deepEqual(await names(db.QcItem.where("i => i.name == 'a  b'").cache()), ['a  b']);
        if (eng.name === 'mysql') return;       // compares without case
        await db.QcItem.insert({ name: 'ann' });
        assert.deepEqual(await names(db.QcItem.where("i => i.name == 'ann'").cache()), ['ann']);
        assert.deepEqual(await names(db.QcItem.where("i => i.name == 'ANN'").cache()), []);
    });

    test(`[${eng.name}] rows a transaction rolled back do not stay in the cache`, eng.opts, async () => {
        const { db } = await eng.open([QcItem]);
        await db.QcItem.insert({ name: 'kept' });
        await assert.rejects(() => db.transaction(async () => {
            await db.QcItem.insert({ name: 'ghost' });
            assert.deepEqual(await names(db.QcItem.cache()), ['ghost', 'kept'], 'inside, the transaction sees its own rows');
            throw new Error('undo');
        }), /undo/);
        assert.deepEqual(await names(db.QcItem.cache()), ['kept']);
        assert.equal((await db.QcItem.orderByDescending('i => i.id').cache().first()).name, 'kept');
    });

    test(`[${eng.name}] inside a transaction a cached query sees what the transaction wrote`, eng.opts, async () => {
        const { db } = await eng.open([QcItem]);
        await db.QcItem.insert({ name: 'before' });
        assert.deepEqual(await names(db.QcItem.cache()), ['before']);
        await db.transaction(async () => {
            await db.execute(`UPDATE ${eng.quote('QcItem')} SET ${eng.quote('name')} = 'after'`);
            assert.deepEqual(await names(db.QcItem.cache()), ['after']);
        });
    });

    test(`[${eng.name}] what others cached while a transaction was open is dropped by its commit`, eng.opts, async () => {
        const { db, Context } = await eng.open([QcItem]);
        const other = new Context();
        await db.QcItem.insert({ name: 'before' });
        let written, read;
        const wrote = new Promise(resolve => { written = resolve; });
        const didRead = new Promise(resolve => { read = resolve; });
        const work = db.transaction(async () => {
            await db.QcItem.where('i => i.id == $$', 1).executeUpdate({ name: 'after' });
            written();
            await didRead;
        });
        await wrote;
        // SQLite has one connection, so there this read is in the transaction too, and is not kept.
        await names(other.QcItem.cache());
        read();
        await work;
        assert.deepEqual(await names(other.QcItem.cache()), ['after']);
    });
}

// Until 1.56.0 the rows of a read that was still running when somebody else saved were cached after the save dropped the old ones.
for (const eng of engines('query-cache-late')) {
    for (const how of ['toList', 'single']) test(`[${eng.name}] ${how}(): rows read before a change are not cached after it`, eng.opts, async () => {
        const { db, Context } = await eng.open([QcItem]);
        await db.QcItem.insert({ name: 'before' });
        const reader = new Context();
        await reader._ensureReady();
        const method = how === 'toList' ? 'all' : 'get';
        const read = reader._SQLEngine[method];
        reader._SQLEngine[method] = async function (...args) {
            const rows = await read.apply(this, args);
            reader._SQLEngine[method] = read;
            await db.transaction(() => db.QcItem.where('i => i.id == $$', 1).executeUpdate({ name: 'after' }));
            return rows;
        };
        const ask = async () => { const r = await reader.QcItem.where('i => i.id == $$', 1).cache()[how](); return (Array.isArray(r) ? r[0] : r).name; };
        assert.equal(await ask(), 'before');
        assert.equal(await ask(), 'after');
    });

    test(`[${eng.name}] rows read before clearQueryCache() are not cached after it`, eng.opts, async () => {
        const { db, Context } = await eng.open([QcItem]);
        await db.QcItem.insert({ name: 'before' });
        const reader = new Context();
        await reader._ensureReady();
        const all = reader._SQLEngine.all;
        reader._SQLEngine.all = async function (...args) {
            const rows = await all.apply(this, args);
            reader._SQLEngine.all = all;
            await db.execute(`UPDATE ${eng.quote('QcItem')} SET ${eng.quote('name')} = 'after'`);
            db.clearQueryCache();
            return rows;
        };
        await reader.QcItem.cache().toList();
        assert.deepEqual(await names(reader.QcItem.cache()), ['after']);
    });
}

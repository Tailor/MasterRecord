/**
 * A cache in Redis gives rows, as the cache in memory does, and never old ones.
 *
 * Until 1.56.0 a row that came from Redis was a plain object: no save(), no
 * relations, no key of its belongsTo(), and its values were those of the
 * class's getters. With ioredis, no process heard of the changes of another.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';
import RedisQueryCache from '../../Cache/RedisQueryCache.js';

/** A Redis server with the calls of ioredis, or with those node-redis has for a subscription. */
function redisServer({ callback = false } = {}) {
    const store = new Map();
    const listeners = new Set();
    const client = () => {
        const channels = new Set();
        return {
            async get(key) { return store.get(key) ?? null; },
            async setex(key, _seconds, value) { store.set(key, String(value)); return 'OK'; },
            async keys(pattern) { return [...store.keys()].filter(k => k.startsWith(pattern.replace(/\*$/, ''))); },
            async del(...keys) { return keys.filter(k => store.delete(k)).length; },
            async publish(channel, message) { for (const listener of listeners) listener(channel, message); return listeners.size; },
            duplicate: client,
            async subscribe(channel, heard) {
                channels.add(channel);
                if (callback) { listeners.add((at, message) => { if (at === channel) heard(message); }); return; }
                if (heard) heard(null, channels.size);
            },
            on(event, handler) { if (event === 'message') listeners.add((at, message) => { if (channels.has(at)) handler(at, message); }); return this; },
        };
    };
    return { store, client: client() };
}

class RcOwner {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    notes(db) { db.hasMany('RcNote', 'owner_id'); }
}
class RcNote {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string().get(v => `<${v}>`); }
    bytes(db) { db.binary().nullable(); }
    big(db) { db.bigint().nullable(); }
    active(db) { db.boolean().default(false); }
    Owner(db) { db.belongsTo('RcOwner', 'owner_id').nullable(); }
}

for (const eng of engines('redis-cache')) {
    const open = async (redis) => {
        const made = await eng.open([RcOwner, RcNote], { setup: (ctx) => { ctx._queryCache = new RedisQueryCache(redis.client, { ttl: 300, prefix: 'rc:' }); } });
        await made.db.RcOwner.insert({ name: 'ann' });
        await made.db.RcNote.insert({ title: 'one', bytes: Buffer.from([0, 255, 7]), big: 12345678901, active: true, owner_id: 1 });
        return made;
    };

    test(`[${eng.name}] a row from Redis is a row: its key, its bytes, its relations and save()`, eng.opts, async () => {
        const redis = redisServer();
        const { db, Context } = await open(redis);
        const [first] = await db.RcNote.cache().toList();
        const other = new Context();           // another process: nothing in memory yet
        await other._ensureReady();
        let asked = 0;
        other.on('command', () => { asked++; });
        for (const read of [async () => (await other.RcNote.cache().toList())[0], async () => (await other.RcNote.cache().toList())[0]]) {
            const row = await read();
            assert.equal(asked, 0, 'answered from Redis');
            assert.equal(row.title, '<one>', 'the getter runs once');
            assert.equal(row.owner_id, 1);
            assert.deepEqual(row.bytes, Buffer.from([0, 255, 7]));
            assert.equal(String(row.big), '12345678901');
            assert.equal(row.active, true);
            assert.deepEqual(row.toObject(), first.toObject());
        }
        const row = (await other.RcNote.cache().toList())[0];
        assert.equal((await row.Owner).name, 'ann');
        row.title = 'two';
        await row.save();
        assert.equal((await db.RcNote.findById(1)).title, '<two>');
        assert.equal((await db.RcNote.cache().toList())[0].title, '<two>', 'and the save dropped the old rows');
    });

    test(`[${eng.name}] single(), include(), pluck() and toObjectList() are answered from Redis too`, eng.opts, async () => {
        const redis = redisServer();
        const { db, Context } = await open(redis);
        const reads = {
            single: async (c) => (await c.RcNote.where('n => n.id == $$', 1).cache().single()).toObject(),
            include: async (c) => (await c.RcOwner.include('o => o.notes').cache().toList())[0].toObject(),
            pluck: (c) => c.RcNote.cache().pluck('title'),
            plain: (c) => c.RcNote.cache().toObjectList(),
            projection: (c) => c.RcNote.asNoTracking().select('n => n.title').cache().toList(),
        };
        const other = new Context();
        for (const [name, read] of Object.entries(reads)) {
            const direct = await read(db);
            assert.deepEqual(await read(other), direct, name);
        }
        assert.equal((await reads.include(other)).notes.length, 1);
    });

    for (const callback of [false, true]) test(`[${eng.name}] a process hears of the changes of another (${callback ? 'node-redis' : 'ioredis'})`, eng.opts, async () => {
        const redis = redisServer({ callback });
        const { db, Context } = await open(redis);
        const other = new Context();
        const names = async (c) => (await c.RcOwner.cache().toList()).map(o => o.name);
        assert.deepEqual(await names(other), ['ann']);
        await db.RcOwner.where('o => o.id == $$', 1).executeUpdate({ name: 'bob' });
        assert.deepEqual(await names(other), ['bob']);
    });

    test(`[${eng.name}] rows read before another process's change are not kept in Redis`, eng.opts, async () => {
        const redis = redisServer();
        const { db, Context } = await open(redis);
        const other = new Context();
        await other._ensureReady();
        const all = other._SQLEngine.all;
        other._SQLEngine.all = async function (...args) {
            const rows = await all.apply(this, args);
            other._SQLEngine.all = all;
            await db.RcOwner.where('o => o.id == $$', 1).executeUpdate({ name: 'bob' });
            return rows;
        };
        await other.RcOwner.cache().toList();
        assert.equal((await other.RcOwner.cache().toList())[0].name, 'bob');
        assert.equal((await db.RcOwner.cache().toList())[0].name, 'bob');
    });
}

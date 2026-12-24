/**
 * The parameter of a lambda is a name of the app's own: `user`, `order` and `group` work like `u`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class LnTeam { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class LnMember { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } n(db) { db.integer(); } team(db) { db.integer(); } }

const ids = (rows) => rows.map((r) => r.id);

for (const eng of engines('lambda-names')) {
    test(`[${eng.name}] a parameter that is a word of SQL`, eng.opts, async () => {
        const { db } = await eng.open([LnTeam, LnMember]);
        await db.LnTeam.insert([{ name: 'red' }, { name: 'blue' }]);
        await db.LnMember.insert([{ name: 'ann', n: 1, team: 1 }, { name: 'bob', n: 2, team: 1 }, { name: 'cid', n: 2, team: 2 }]);
        db.clearChangeTracker();

        assert.deepEqual(ids(await db.LnMember.where((user) => user.n == $$, 2).orderBy((user) => user.id).toList()), [2, 3], 'user');
        assert.deepEqual(ids(await db.LnMember.where((order) => order.n == $$ && order.name == 'bob', 2).toList()), [2], 'order');
        assert.deepEqual(ids(await db.LnMember.where((group) => group.name.like($$), '%b%').toList()), [2], 'group');
        for (const word of ['index', 'key', 'row', 'table', 'select', 'end', 'left', 'to', 'check', 'column', 'limit', 'desc', 'values', 'read', 'system', 'User']) {
            assert.deepEqual(ids(await db.LnMember.where(`${word} => ${word}.n == $$`, 1).toList()), [1], word);
        }
        assert.equal(await db.LnMember.where((user) => user.n == $$, 2).count(), 2);
        assert.equal(await db.LnMember.where((user) => user.n == $$, 2).max('id'), 3);
        assert.deepEqual(await db.LnMember.where((user) => user.n > $$, 0).groupBy((user) => user.n).aggregate({ c: 'count' }), [{ n: 1, c: 1 }, { n: 2, c: 2 }]);
        assert.deepEqual(ids(await db.LnMember.where((user) => user.team.any($$), db.LnTeam.where((group) => group.name == $$, 'blue').select((group) => group.id)).toList()), [3]);

        const joined = await db.LnMember.where((user) => user.n == $$, 2).join(db.LnTeam, (user) => user.team, (group) => group.id)
            .where((group) => group.name != $$, 'green').orderByDescending((user) => user.id).pick((user) => user.name, { team: (group) => group.name }).toList();
        assert.deepEqual(joined, [{ name: 'cid', team: 'blue' }, { name: 'bob', team: 'red' }]);

        assert.equal(await db.LnMember.where((user) => user.name == $$, 'ann').executeUpdate({ n: 9 }), 1);
        assert.equal(await db.LnMember.where((user) => user.n == $$, 9).executeDelete(), 1);
        assert.equal(await db.LnMember.count(), 2);
    });
}

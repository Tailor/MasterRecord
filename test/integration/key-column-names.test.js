/**
 * The column that keeps the key of a relation has a name of its own, `team_id` for Team. where() and select() know it.
 * Until 1.61.0 pluck(), thenBy(), max() and the like, groupBy(), pick(), join(), executeUpdate() and upsert() did not,
 * unless the class declared the column too, and pluck('Team') asked for a column of that name.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class KcTeam { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class KcPlayer { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } Team(db) { db.belongsTo('KcTeam', 'team_id').nullable(); } }

for (const eng of engines('key-columns')) {
    test(`[${eng.name}] the column of a relation by its own name`, eng.opts, async () => {
        const { db } = await eng.open([KcTeam, KcPlayer]);
        const [red, blue] = await db.KcTeam.insert([{ name: 'red' }, { name: 'blue' }]);
        const rows = [['ann', blue.id], ['bob', red.id], ['bob', blue.id], ['cat', null]];
        for (const [name, team_id] of rows) await db.KcPlayer.insert({ name, team_id });
        const players = () => db.KcPlayer.orderBy('p => p.name');

        for (const name of ['team_id', 'Team']) {
            assert.deepEqual(await db.KcPlayer.orderBy('p => p.id').pluck(name), rows.map(r => r[1]), `pluck ${name}`);
            assert.deepEqual(await players().thenBy(`p => p.${name}`).pluck('team_id'), [blue.id, red.id, blue.id, null], `thenBy ${name}`);
            assert.deepEqual(await players().thenByDescending(name).pluck('team_id'), [blue.id, blue.id, red.id, null], `thenByDescending ${name}`);
            assert.equal(await db.KcPlayer.max(name), blue.id);
            assert.equal(await db.KcPlayer.countDistinct(`p => p.${name}`), 2);
            const groups = await db.KcPlayer.where('p => p.team_id != null').groupBy(`p => p.${name}`).aggregate({ n: 'count', top: ['max', name] }, { orderBy: ['team_id'] });
            assert.deepEqual(groups, [{ [name]: red.id, n: 1, top: red.id }, { [name]: blue.id, n: 2, top: blue.id }]);
            assert.deepEqual(await players().take(1).pick({ team: `p => p.${name}` }).toList(), [{ team: blue.id }]);
            assert.deepEqual(await db.KcPlayer.where('p => p.name == $$', 'ann').join(db.KcTeam, `p => p.${name}`, 't => t.id').pick({ key: `p => p.${name}`, team: 't => t.name' }).toList(), [{ key: blue.id, team: 'blue' }]);
        }

        assert.equal(await db.KcPlayer.where('p => p.name == $$', 'cat').executeUpdate({ team_id: red.id }), 1);
        assert.deepEqual(await db.KcPlayer.where('p => p.name == $$', 'cat').pluck('team_id'), [red.id]);
        const [cat] = await db.KcPlayer.where('p => p.name == $$', 'cat').asNoTracking().toList();
        await db.KcPlayer.upsert({ id: cat.id, name: 'cat', team_id: blue.id }, { on: ['id'] });
        assert.deepEqual(await db.KcPlayer.where('p => p.name == $$', 'cat').pluck('team_id'), [blue.id]);
        await db.bulkUpdate('KcPlayer', [{ id: cat.id, team_id: null }]);
        assert.deepEqual(await db.KcPlayer.where('p => p.name == $$', 'cat').pluck('team_id'), [null]);

        await assert.rejects(() => db.KcPlayer.pluck('team'), /Field 'team' does not exist on KcPlayer/);
        assert.throws(() => players().thenBy('p => p.team'), /'team' is not a column of KcPlayer/);
        await assert.rejects(() => db.KcPlayer.max('team'), /'team' is not a column of KcPlayer/);
    });
}

/**
 * A context with a tablePrefix: relations, lists, links, query filters, bulk writes and composite indexes find the
 * tables by the names the classes have.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class TpTeam { code(db) { db.string().primary(); } name(db) { db.string(); } players(db) { db.hasMany('TpPlayer'); } }
class TpTag { id(db) { db.integer().primary().auto(); } label(db) { db.string(); } }
class TpPlayer {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    gone(db) { db.boolean().default(false); }
    TpTeam(db) { db.belongsTo('TpTeam', 'team_code').nullable(); }
    tags(db) { db.manyToMany('TpTag'); }
}
class TpPost { id(db) { db.integer().primary().auto(); } title(db) { db.string(); } marks(db) { db.hasManyThrough('TpMark'); } }
class TpMark { id(db) { db.integer().primary().auto(); } TpPost(db) { db.belongsTo('TpPost'); } TpTag(db) { db.belongsTo('TpTag'); } }

const options = {
    before: (ctx) => {
        ctx.tablePrefix = 'tp_';
        ctx.compositeIndex(TpPlayer, ['name', 'team_code'], { unique: true, name: 'ux_tp_player' });
    },
    setup: (ctx) => {
        ctx.queryFilter('TpPlayer', 'here', 'p => p.gone == false');
        // This is about names in queries and saves: the tables come without foreign keys.
        for (const entity of ctx.__entities) for (const column of Object.values(entity)) if (column?.relationshipType === 'belongsTo') column.fkConstraint = false;
    },
};

for (const eng of engines('table-prefix')) {
    test(`[${eng.name}] relations of entities whose tables have a prefix`, eng.opts, async () => {
        const { db, Context } = await eng.open([TpTeam, TpTag, TpPlayer, TpPost, TpMark], options);
        const team = db.tp_TpTeam.new();
        team.code = 'red'; team.name = 'Red';
        const ann = db.tp_TpPlayer.new();
        ann.name = 'ann'; ann.TpTeam = team; ann.tags = [{ label: 'x' }];
        const bob = db.tp_TpPlayer.new();
        bob.name = 'bob'; bob.team_code = 'red';
        await db.saveChanges();
        await db.entry(bob).collection('tags').add({ label: 'y' });
        await db.saveChanges();

        const read = new Context();
        const red = await read.tp_TpTeam.include((t) => t.players).first();
        assert.deepEqual(red.players.map((p) => p.name).sort(), ['ann', 'bob']);
        const players = await read.tp_TpPlayer.include((p) => p.tags).orderBy((p) => p.id).toList();
        assert.deepEqual(players.map((p) => p.tags.map((t) => t.label)), [['x'], ['y']]);

        const post = await db.tp_TpPost.insert({ title: 'p' });
        await db.tp_TpMark.insert({ TpPost: post.id, TpTag: 1 });
        assert.deepEqual((await new Context().tp_TpPost.include((p) => p.marks).first()).marks.map((t) => t.label), ['x']);
    });

    test(`[${eng.name}] names of a prefixed context: filters, bulk writes, entries, indexes`, eng.opts, async () => {
        const { db } = await eng.open([TpTeam, TpTag, TpPlayer, TpPost, TpMark], options);
        const made = await db.bulkCreate('TpPlayer', [{ name: 'ann' }, { name: 'bob', gone: true }, { name: 'cat' }]);
        assert.deepEqual(await db.tp_TpPlayer.orderBy((p) => p.id).pluck('name'), ['ann', 'cat'], 'the filter holds');
        await db.bulkUpdate('TpPlayer', [{ id: made[0].id, name: 'eve' }]);
        assert.equal(await db.bulkDelete('tp_TpPlayer', [made[1].id, made[2].id]), 1);
        db.removeQueryFilter('TpPlayer', 'here');
        assert.deepEqual(await db.tp_TpPlayer.orderBy((p) => p.id).pluck('name'), ['eve', 'bob']);
        await db.tp_TpPlayer.first();
        assert.equal(db.entries('TpPlayer').length, 1);
        assert.deepEqual(db.tp_TpPlayer.__entity.__compositeIndexes.map((i) => i.name), ['ux_tp_player']);
    });
}

/**
 * ctx.database.explain(fn), analyze(table) and pragma(name, value), new in 1.48, and size(), new in 1.62.
 *
 * SQLite always runs; MySQL and PostgreSQL run when MR_TEST_MYSQL_URL / MR_TEST_PG_URL are set (see engineTargets.js).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlTarget, postgresTarget } from './engineTargets.js';

const { default: masterrecord } = await import('../../MasterRecord.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-plans-'));
process.env.master = process.env.master || 'testing';

class PlNote {
    id(db) { db.integer().primary().auto(); }
    team(db) { db.integer().notNullable().index('ix_plnote_team'); }
    body(db) { db.string(); }
}

const own = (target) => target && { ...target, database: `mr_plans_${process.pid}` };
const ENGINES = [
    { name: 'sqlite', envVar: '', target: { type: 'sqlite', connection: path.join(root, 'plans.sqlite3') } },
    { name: 'mysql', envVar: 'MR_TEST_MYSQL_URL', target: own(mysqlTarget()) },
    { name: 'postgres', envVar: 'MR_TEST_PG_URL', target: own(postgresTarget()) },
];

after(async () => { await masterrecord.context.closeAll(); fs.rmSync(root, { recursive: true, force: true }); });

for (const eng of ENGINES) {
    test(`${eng.name}: explain, analyze, pragma and size`, { skip: eng.target ? false : `set ${eng.envVar} to run` }, async () => {
        class plansContext extends masterrecord.context { constructor() { super(); this.env(eng.target); this.dbset(PlNote); } }
        const ctx = new plansContext();
        await ctx.database.ensureCreated();
        try {
            for (let i = 0; i < 4; i++) await ctx.PlNote.upsert(Array.from({ length: 500 }, (_, k) => ({ id: i * 500 + k + 1, team: i * 500 + k, body: 'x' })), { on: ['id'], update: false });
            await ctx.database.analyze('PlNote');
            await ctx.database.analyze(['PlNote']);

            let found;
            const plans = await ctx.database.explain(async () => {
                found = await ctx.PlNote.where((n) => n.team == $$, 7).toObjectList();
                await ctx.PlNote.where((n) => n.team == $$, 8).executeUpdate({ body: 'y' });
                await ctx.PlNote.where((n) => n.body == $$, 'x').count();
            });
            assert.equal(found.length, 1);
            assert.equal(plans.length, 2, 'the reads only');
            assert.match(plans[0].plan, /ix_plnote_team/);
            assert.ok(plans[0].params.map(Number).includes(7));
            assert.ok(plans[1].plan && !/ix_plnote_team/.test(plans[1].plan));
            assert.equal((await ctx.PlNote.where((n) => n.id == $$, 9).single()).body, 'y', 'the write ran once, as usual');

            await assert.rejects(ctx.database.explain('SELECT 1'), /takes a function/);
            await assert.rejects(ctx.database.explain(async () => { throw new Error('from the reads'); }), /from the reads/);
            await assert.rejects(ctx.database.analyze('Nothing'), /does not exist/);
            await assert.rejects(ctx.database.analyze('PlNote"; DROP TABLE "PlNote'), /identifiers/);

            const bytes = await ctx.database.size();
            assert.ok(Number.isInteger(bytes) && bytes >= 16384, `size(): ${bytes}`);

            if (eng.name !== 'sqlite') { await assert.rejects(ctx.database.pragma('cache_size'), /SQLite setting/); return; }
            const ids = async () => (await ctx.PlNote.where((n) => n.id < $$, 4).toObjectList()).map((n) => n.id);
            assert.equal(await ctx.database.pragma('reverse_unordered_selects', true), 1);
            assert.deepEqual(await ids(), [3, 2, 1]);
            assert.equal(await ctx.database.pragma('reverse_unordered_selects', false), 0);
            assert.deepEqual(await ids(), [1, 2, 3]);
            assert.equal(await ctx.database.pragma('busy_timeout', 1234), 1234);
            await assert.rejects(ctx.database.pragma('cache_size; DROP TABLE PlNote'), /letters and underscores/);
            await assert.rejects(ctx.database.pragma('cache_size', '1; DROP TABLE PlNote'), /one word/);
        } finally {
            if (eng.name !== 'sqlite') await ctx.database.ensureDeleted();
        }
    });
}

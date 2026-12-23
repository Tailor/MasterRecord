/**
 * The seeds in generated migrations. Until 1.54.1 every new migration wrote all
 * seeds of the context again, so a row without a key was there twice; a child's
 * seed could come before its parent's table; and the code that seedConfig({
 * generateDownMigrations: true }) wrote removed nothing: it called findById() on
 * the table's definition. down() also dropped a parent before its children, which
 * PostgreSQL and MySQL refuse.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Migration from '../../Migrations/migrations.js';
import { engines, context } from './tables.js';

class GsParent { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class GsChild { id(db) { db.integer().primary().auto(); } Parent(db) { db.belongsTo('GsParent', 'parent_id'); } name(db) { db.string(); } }
class GsLog { id(db) { db.integer().primary().auto(); } text(db) { db.string(); } }

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-generated-seeds-'));
process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
const main = pathToFileURL(path.resolve(import.meta.dirname, '..', '..', 'MasterRecord.js')).href;
let made = 0;

/** What a migration from \`old\` to the model of \`Ctx\` would be; `code` is its text, `run` its class. */
async function generate(Ctx, old) {
    const db = new Ctx();
    await db._ensureReady();
    const tool = new Migration();
    const schema = tool.cleanEntities(db.__entities);
    const seeds = db.getOrderedSeedData();
    const changed = tool.hasChanges(old.schema, schema, seeds, old.seedData);
    const code = tool.template('Step', old.schema, schema, seeds, db.__contextSeedConfig, null, old.seedData);
    const file = path.join(folder, `${++made}.mjs`);
    fs.writeFileSync(file, code.replace(`'masterrecord'`, JSON.stringify(main)));
    const Step = (await import(pathToFileURL(file).href)).default;
    const table = tool.buildUpObject(old.schema, schema);
    const snapshot = JSON.parse(JSON.stringify({ schema, seedData: seeds }));
    return { changed, code, snapshot, up: () => new Step(Ctx).up(table), down: () => new Step(Ctx).down(table) };
}
const EMPTY = { schema: [], seedData: {} };
const written = (code) => [...code.split('async down')[0].matchAll(/this\.seed\('(\w+)'/g)].map(m => m[1]);

for (const eng of engines('generated-seeds')) {
    test(`[${eng.name}] seeds are written once, parents first, and down() takes them out`, eng.opts, async () => {
        const { db, config } = await eng.open([GsParent, GsChild, GsLog]);
        for (const name of ['GsChild', 'GsParent', 'GsLog']) await db.execute(`DROP TABLE ${eng.quote(name)}`);
        const make = (seed) => class extends context {
            constructor() { super(); this.env(config); this.seedConfig({ generateDownMigrations: true, onRollbackError: 'throw' }); seed(this); }
        };
        // The child is registered first.
        const first = (ctx) => {
            ctx.dbset(GsChild).seed([{ id: 1, parent_id: 1, name: 'c' }]);
            ctx.dbset(GsParent).seed([{ id: 1, name: 'p' }]);
            ctx.dbset(GsLog).seed([{ text: 'no key' }]);
        };

        const init = await generate(make(first), EMPTY);
        assert.ok(written(init.code).indexOf('GsParent') < written(init.code).indexOf('GsChild'), init.code);

        const same = await generate(make(first), init.snapshot);
        assert.equal(same.changed, false, 'the snapshot holds these seeds');
        assert.deepEqual(written(same.code), []);

        const more = await generate(make((ctx) => {
            first(ctx);
            ctx.dbset(GsParent).seed([{ id: 3, name: 'r' }]);
        }), init.snapshot);
        assert.equal(more.changed, true);
        assert.deepEqual(written(more.code), ['GsParent'], 'only the new one');

        // PostgreSQL and MySQL make a table only after the one it points at.
        const ordered = await generate(make((ctx) => {
            ctx.dbset(GsParent).seed([{ id: 1, name: 'p' }]);
            ctx.dbset(GsChild).seed([{ id: 1, parent_id: 1, name: 'c' }]);
            ctx.dbset(GsLog).seed([{ text: 'no key' }]);
        }), EMPTY);
        await ordered.up();
        assert.equal(await db.GsChild.count(), 1);
        await more.up();
        const parents = async () => (await db.GsParent.orderBy(r => r.id).toList()).map(r => r.id);
        assert.deepEqual(await parents(), [1, 3]);
        assert.equal(await db.GsLog.count(), 1, 'the row without a key is there once');

        await more.down();
        assert.deepEqual(await parents(), [1], 'its own seed is gone, the other stays');
        await ordered.down();    // the child's table goes before its parent's
        await assert.rejects(() => db.GsParent.count(), /does not exist/);
    });
}

test('a table that points at itself does not spoil the order', async () => {
    class GsTree { id(db) { db.integer().primary().auto(); } Up(db) { db.belongsTo('GsTree', 'up_id').nullable(); } }
    class Ctx extends context {
        constructor() {
            super(); this.env({ type: 'better-sqlite3', connection: path.join(folder, 'tree.sqlite') });
            this.dbset(GsTree).seed([{ id: 1 }]);
            this.dbset(GsChild).seed([{ id: 1, parent_id: 1, name: 'c' }]);
            this.dbset(GsParent).seed([{ id: 1, name: 'p' }]);
        }
    }
    const db = new Ctx();
    const names = Object.keys(db.getOrderedSeedData());
    assert.ok(names.indexOf('GsParent') < names.indexOf('GsChild'), names.join());
    await db.close();
});

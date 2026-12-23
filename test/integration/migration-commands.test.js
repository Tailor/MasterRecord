/**
 * The commands that write, apply and take back migrations, on a small project
 * with two contexts. Until 1.54.1
 *   - enable-migrations-all passed over a context that imports 'masterrecord/context';
 *   - add-migration-all left the snapshot, so the next migration held the same changes again;
 *   - the generated down() left the indexes, and SQLite then refused to drop their column;
 *   - update-database-target kept the records of what it took back, so that
 *     update-database never applied it again.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { engines, context } from './tables.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(root, 'Migrations', 'cli.js');
const FIRST = `export default class McRow { id(db){db.integer().primary().auto();} name(db){db.string();} }\n`;
const SECOND = `export default class McRow {
    static compositeIndexes = [{ columns: ['name', 'sku'], name: 'idx_mc_name_sku' }];
    id(db){db.integer().primary().auto();} name(db){db.string();} sku(db){db.string(40).nullable().index();}
}\n`;

/** A command, and what it said; it must succeed. */
function run(args, cwd) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, NODE_ENV: 'development', master: 'development' } });
        let out = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { out += d; });
        child.on('close', (code) => (code ? reject(new Error(`masterrecord ${args.join(' ')} ended with ${code}:\n${out}`)) : resolve(out)));
    });
}

// Each engine has its own database and folder, and a command mostly waits: side by side.
describe('the migration commands', { concurrency: true }, () => { for (const eng of engines('migration-commands')) {
    test(`[${eng.name}] a migration is written once, applied, taken back and applied again`, eng.opts, async (t) => {
        fs.mkdirSync(path.join(root, 'test', 'fixtures'), { recursive: true });
        const dir = fs.mkdtempSync(path.join(root, 'test', 'fixtures', 'mig-commands-'));
        let drop = async () => {};
        t.after(async () => { await drop(); fs.rmSync(dir, { recursive: true, force: true }); });
        for (const d of ['app/models', 'app/other', 'config/environments', 'node_modules']) fs.mkdirSync(path.join(dir, d), { recursive: true });
        fs.symlinkSync(root, path.join(dir, 'node_modules', 'masterrecord'), 'dir');
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'mig-commands', type: 'module' }));
        const entity = (source) => fs.writeFileSync(path.join(dir, 'app/models/McRow.js'), source);
        entity(FIRST);
        fs.writeFileSync(path.join(dir, 'app/other/McOther.js'), FIRST.replace('McRow', 'McOther'));
        const contextFile = (name, model, from) => `${from}
import Model from './${model}.js';
export default class ${name} extends context { constructor(){ super(); this.env('./config/environments'); this.dbset(Model); } }\n`;
        fs.writeFileSync(path.join(dir, 'app/models/rowContext.js'), contextFile('rowContext', 'McRow', `import context from 'masterrecord/context';`));
        fs.writeFileSync(path.join(dir, 'app/other/otherContext.js'), contextFile('otherContext', 'McOther', `import { context } from 'masterrecord';`));
        const settings = eng.target();
        if (eng.name === 'sqlite') settings.connection = path.join(dir, 'mc.sqlite');
        fs.writeFileSync(path.join(dir, 'config/environments/env.development.json'), JSON.stringify({ rowContext: settings, otherContext: settings }));

        class Look extends context { constructor() { super(); this.env({ ...settings }); } }
        const db = new Look();
        await db._ensureReady();
        drop = async () => { for (const name of ['McRow', 'McOther']) await db.execute(`DROP TABLE IF EXISTS ${eng.quote(name)}`); };
        await drop();
        const columns = async () => (await db._SQLEngine.getTableInfo('McRow')).map(c => c.name || c.COLUMN_NAME).sort();
        const folder = path.join(dir, 'app/models/db/migrations');
        const files = (at = folder) => fs.readdirSync(at).filter(f => f.endsWith('_migration.js')).sort();

        await run(['enable-migrations-all'], dir);
        assert.ok(fs.existsSync(path.join(folder, 'rowcontext_contextSnapShot.json')), "a context that imports 'masterrecord/context'");
        assert.ok(fs.existsSync(path.join(dir, 'app/other/db/migrations/othercontext_contextSnapShot.json')), 'one that imports it by name');

        await run(['add-migration-all', 'Init'], dir);
        assert.equal(files().length, 1);
        assert.match(await run(['add-migration-all', 'Again'], dir), /No migrations created/);
        assert.equal(files().length, 1, 'nothing changed, so there is nothing to write');

        await run(['update-database', 'rowContext'], dir);

        entity(SECOND);
        await run(['add-migration', 'AddSku', 'rowContext'], dir);
        const [init, addSku] = files();
        const down = fs.readFileSync(path.join(folder, addSku), 'utf8').split(/async down/)[1];
        assert.match(down, /dropIndex\([^)]*"sku"[\s\S]*dropCompositeIndex\([^)]*idx_mc_name_sku[\s\S]*dropColumn\(/, 'indexes go before their column');

        const applied = async () => (await run(['migrations-status', 'rowContext'], dir)).split(/Pending/i)[0];
        await run(['update-database', 'rowContext'], dir);
        assert.deepEqual(await columns(), ['id', 'name', 'sku']);
        assert.ok((await applied()).includes(addSku));

        await run(['update-database-target', init], dir);
        assert.deepEqual(await columns(), ['id', 'name']);
        const left = await applied();
        assert.ok(left.includes(init) && !left.includes(addSku), left);

        assert.match(await run(['update-database-target', init], dir), /Nothing to roll back/);
        await run(['update-database', 'rowContext'], dir);
        assert.deepEqual(await columns(), ['id', 'name', 'sku'], 'and it can be applied again');
    });
} });

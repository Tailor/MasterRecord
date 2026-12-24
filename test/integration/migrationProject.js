/** A small project on disk with one context, for tests that run the `masterrecord` commands. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { context } from './tables.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(root, 'Migrations', 'cli.js');

/** A command, and what it said; it must succeed, unless `fails` is set: then it must not. */
export function run(args, cwd, { fails = false } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, NODE_ENV: 'development', master: 'development' } });
        let out = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { out += d; });
        child.on('close', (code) => ((code !== 0) === fails ? resolve(out) : reject(new Error(`masterrecord ${args.join(' ')} ended with ${code}:\n${out}`))));
    });
}

/** The statements of a script. PostgreSQL takes it whole: a function in it has statements of its own. */
export const statementsOf = (eng, file) => {
    const text = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim() && !l.startsWith('--')).join('\n');
    return eng.name === 'postgres' ? [text] : text.split(/;\s*\n/).map(s => s.trim().replace(/;$/, '')).filter(Boolean);
};

/**
 * @param {object} t - The test: the project and its tables go when it ends
 * @param {object} eng - One of engines()
 * @param {string[]} tables - Every table the test makes, children first
 * @param {Object<string, string>} models - Source of each entity class, by name
 */
export async function project(t, eng, tables, models) {
    fs.mkdirSync(path.join(root, 'test', 'fixtures'), { recursive: true });
    const dir = fs.mkdtempSync(path.join(root, 'test', 'fixtures', 'mig-project-'));
    let drop = async () => {};
    t.after(async () => { try { await drop(); } finally { fs.rmSync(dir, { recursive: true, force: true }); } });
    for (const d of ['app/models', 'config/environments', 'node_modules']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.symlinkSync(root, path.join(dir, 'node_modules', 'masterrecord'), 'dir');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'mig-project', type: 'module' }));
    const settings = eng.target();
    if (eng.name === 'sqlite') settings.connection = path.join(dir, 'project.sqlite');
    fs.writeFileSync(path.join(dir, 'config/environments/env.development.json'), JSON.stringify({ rowContext: settings }));

    /** Write the entities and the context that has them, in this order. */
    const write = (entities) => {
        for (const [name, source] of Object.entries(entities)) fs.writeFileSync(path.join(dir, 'app/models', `${name}.js`), `export default ${source}\n`);
        fs.writeFileSync(path.join(dir, 'app/models/rowContext.js'), `import context from 'masterrecord/context';
${Object.keys(entities).map(n => `import ${n} from './${n}.js';`).join('\n')}
export default class rowContext extends context { constructor(){ super(); this.env('./config/environments'); ${Object.keys(entities).map(n => `this.dbset(${n});`).join(' ')} } }\n`);
    };
    write(models);

    class Look extends context { constructor() { super(); this.env({ ...settings }); } }
    const db = new Look();
    await db._ensureReady();
    drop = async () => {
        if (eng.name === 'sqlite') return;
        for (const name of [...tables, '_masterrecord_migrations']) await db.execute(`DROP TABLE IF EXISTS ${eng.quote(name)}`);
    };
    await drop();
    const folder = path.join(dir, 'app/models/db/migrations');
    return {
        dir, folder, settings, db, write,
        run: (args, options) => run(args, dir, options),
        files: () => fs.readdirSync(folder).filter(f => f.endsWith('_migration.js')).sort(),
        snapshot: () => fs.readFileSync(path.join(folder, 'rowcontext_contextSnapShot.json'), 'utf8'),
        columns: async (table) => (await db._SQLEngine.getTableInfo(table)).map(c => c.name || c.COLUMN_NAME).sort(),
        applied: async () => (await db.database.getAppliedMigrations()).map(m => m.migrationId || m),
    };
}

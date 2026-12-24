/** Migrations that run in this process, for tests of one step after the other. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import schema from '../../Migrations/schema.js';
import Migrator from '../../Migrations/Migrator.js';
import MigrationsAssembly from '../../Migrations/MigrationsAssembly.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** A runner of its own, as each command and each start of an app has. `ups`: the up() of Step1, Step2 and so on. */
export function runner(db, ups) {
    const migrations = ups.map(up => { class Step extends schema {} Step.prototype.up = up; return Step; });
    const files = migrations.map((_, i) => path.join(here, `${1700000000001 + i}_Step${i + 1}_migration.js`));
    return new Migrator({
        context: db, contextCtor: db.constructor, tableObj: {}, migrationsAssembly: new MigrationsAssembly({ files }),
        historyRepository: db.database.historyRepository, databaseCreator: db.database.databaseCreator,
        loadMigration: async (file) => migrations[files.indexOf(file)],
    });
}

/** Run what generateScript() gives. MySQL takes a trigger over the text protocol only; PostgreSQL takes it all at once, for a function has statements of its own. */
export async function runScript(db, sql) {
    const text = sql.split('\n').filter(line => !/^-- (Migration|generated)/.test(line)).join('\n');
    const statements = db.isPostgres ? [text] : text.split(/;\s*\n/).map(s => s.trim()).filter(Boolean);
    for (const statement of statements) await (db.isMySQL ? db._SQLEngine._executeUnprepared(statement) : db.execute(statement));
}

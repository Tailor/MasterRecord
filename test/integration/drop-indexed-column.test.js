/**
 * Migrations that drop a column with an index, there and back.
 *
 * Until 1.58.0
 *   - on MySQL the generated migration failed: the column went first and took its
 *     index along, and the dropIndex() after it found none. down() failed when a
 *     foreign key had no other index;
 *   - on every engine a new index with the name of the old one was dropped again.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engines } from './tables.js';
import { project } from './migrationProject.js';

/** The indexes this file names, as `name(columns)`: each engine has some of its own too. */
const named = async (db, table) => (await db.database.listIndexes(table)).map(i => `${i.name}(${i.columns})${i.unique ? ' unique' : ''}`).filter(i => /^(idx|ux|ix_di)_/.test(i)).sort();

const author = `class DiAuthor { id(db){db.integer().primary().auto();} }`;
const book = (indexes, fields) => ({ DiAuthor: author, DiBook: `class DiBook {
    static compositeIndexes = ${JSON.stringify(indexes)};
    id(db){db.integer().primary().auto();} team(db){db.integer().default(1);} Author(db){db.belongsTo('DiAuthor','author_id').nullable();}
    ${fields}
}` });
const text = (name, more = '') => `${name}(db){db.string(40).nullable()${more};}`;
const BEFORE = book([
    { columns: ['team', 'kind'], unique: true, name: 'ux_team_kind' },
    { columns: ['code', 'kind'], name: 'ux_code_kind' },
    { columns: ['author_id', 'code'], unique: true, name: 'ux_author_code' },
], `${text('code', '.index()')} ${text('kind')} ${text('title', `.index('ix_di_name')`)}`);
const AFTER = book([{ columns: ['author_id', 'label'], unique: true, name: 'ux_author_label' }], text('label', `.index('ix_di_name')`));
const WAS = { columns: ['author_id', 'code', 'id', 'kind', 'team', 'title'], indexes: ['idx_dibook_code(code)', 'ix_di_name(title)', 'ux_author_code(author_id,code) unique', 'ux_code_kind(code,kind)', 'ux_team_kind(team,kind) unique'] };
const IS = { columns: ['author_id', 'id', 'label', 'team'], indexes: ['ix_di_name(label)', 'ux_author_label(author_id,label) unique'] };

// Each engine has its own database and folder, and a command mostly waits: side by side.
describe('a generated migration that drops indexed columns', { concurrency: true }, () => { for (const eng of engines('drop-indexed-column')) {
    test(`[${eng.name}] script, down() and up()`, eng.opts, async (t) => {
        const p = await project(t, eng, ['DiBook', 'DiAuthor'], BEFORE);
        const state = async () => ({ columns: await p.columns('DiBook'), indexes: await named(p.db, 'DiBook') });
        await p.run(['enable-migrations', 'rowContext']);
        await p.run(['add-migration', 'One', 'rowContext']);
        await p.run(['update-database', 'rowContext']);
        assert.deepEqual(await state(), WAS);
        p.write(AFTER);
        await p.run(['add-migration', 'Two', 'rowContext']);

        const file = path.join(p.dir, 'two.sql');
        await p.run(['script', 'rowContext', '-o', file]);
        const sql = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim() && !l.startsWith('--')).join('\n');
        for (const statement of sql.split(/;\s*\n/)) if (statement.trim()) await p.db.execute(statement.trim().replace(/;$/, ''));
        assert.deepEqual(await state(), IS, 'the script');

        await p.run(['update-database-down', 'rowContext']);
        assert.deepEqual(await state(), WAS, 'down()');

        // Two rows that only `kind` tells apart.
        for (const kind of ['a', 'b']) await p.db.execute(`INSERT INTO ${eng.quote('DiBook')} (${eng.quote('team')}, ${eng.quote('kind')}) VALUES (1, '${kind}')`);
        await p.run(['update-database', 'rowContext']);
        assert.deepEqual(await state(), IS, 'up()');
        assert.deepEqual((await p.db.query(`SELECT * FROM ${eng.quote('DiBook')}`)).map(r => r.team), [1, 1], 'the rows stay');
    });
} });

class DsOwner { id(db) { db.integer().primary().auto(); } }
class DsItem {
    static compositeIndexes = [{ columns: ['team', 'code'], unique: true, name: 'ux_ds_team' }];
    id(db) { db.integer().primary().auto(); }
    team(db) { db.integer(); }
    code(db) { db.string(40).nullable().index(); }
    owner_id(db) { db.integer().nullable().index(); }
    Owner(db) { db.belongsTo('DsOwner', 'owner_id').nullable(); }
}

for (const eng of engines('drop-indexed-column-schema')) {
    test(`[${eng.name}] a migration that an older version generated: the column first, then its indexes`, eng.opts, async () => {
        const { db, migration } = await eng.open([DsOwner, DsItem]);
        await db.DsItem.insert([{ team: 1, code: 'a' }, { team: 1, code: 'b' }]);
        for (let i = 0; i < 2; i++) {       // and once more, as after a failed run
            await migration.dropColumn({ tableName: 'DsItem', name: 'code' });
            await migration.dropIndex({ tableName: 'DsItem', columnName: 'code', indexName: 'idx_dsitem_code' });
            await migration.dropCompositeIndex({ tableName: 'DsItem', columns: ['team', 'code'], indexName: 'ux_ds_team', unique: true });
        }
        assert.deepEqual(await named(db, 'DsItem'), ['idx_dsitem_owner_id(owner_id)']);
        assert.deepEqual((await db.query(`SELECT * FROM ${eng.quote('DsItem')}`)).map(r => r.team), [1, 1]);
    });

    test(`[${eng.name}] the only index of a foreign key can go, and the foreign key keeps working`, eng.opts, async () => {
        const { db, migration } = await eng.open([DsOwner, DsItem]);
        await migration.dropIndex({ tableName: 'DsItem', columnName: 'owner_id', indexName: 'idx_dsitem_owner_id' });
        assert.deepEqual(await named(db, 'DsItem'), ['idx_dsitem_code(code)', 'ux_ds_team(team,code) unique']);
        assert.ok((await db.database.listIndexes('DsItem')).some(i => i.columns[0] === 'owner_id'), 'it has one of its own');
        await assert.rejects(() => db.execute(`INSERT INTO ${eng.quote('DsItem')} (${eng.quote('team')}, ${eng.quote('owner_id')}) VALUES (1, 99)`));
    });
}

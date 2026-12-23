/**
 * The commands that write SQL, take a migration away and run migrations again.
 *
 * Until 1.56.0
 *   - `script` for an empty database wrote SQL that did not run: a later migration
 *     was compared with the tables of the database, not with those the script makes;
 *   - `update-database-restart` ran every up() again and recorded nothing;
 *   - `remove-migration` left the changes of the migration in the snapshot, so
 *     the next add-migration said that nothing had changed.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engines } from './tables.js';
import { project } from './migrationProject.js';

const TABLES = ['MfBook', 'MfAuthor'];
const author = (more = '') => `class MfAuthor { id(db){db.integer().primary().auto();} name(db){db.string();} ${more} }`;
const book = (more = '') => `class MfBook { id(db){db.integer().primary().auto();} title(db){db.string();} ${more} }`;
const ONE = { MfAuthor: author() };
const TWO = { MfAuthor: author('mail(db){db.string(80).nullable();}'), MfBook: book(`isbn(db){db.string(40).nullable().index();} Author(db){db.belongsTo('MfAuthor','author_id').nullable();}`) };
const THREE = { MfAuthor: author(), MfBook: book(`isbn(db){db.string(40).nullable().index();} Author(db){db.belongsTo('MfAuthor','author_id').nullable();} pages(db){db.integer().default(1);}`) };
const steps = async (p, ...models) => { for (const [i, m] of models.entries()) { p.write(m); await p.run(['add-migration', `Step${i + 1}`, 'rowContext']); } };

// Each engine has its own database and folder, and a command mostly waits: side by side.
describe('the files of migrations', { concurrency: true }, () => { for (const eng of engines('migration-files')) {
    test(`[${eng.name}] the commands`, eng.opts, async (t) => {
        const p = await project(t, eng, TABLES, ONE);
        await p.run(['enable-migrations', 'rowContext']);
        await steps(p, ONE, TWO, THREE);
        assert.equal(p.files().length, 3);

        await t.test('script: the SQL for an empty database runs as it is, and makes what update-database makes', async () => {
            const file = path.join(p.dir, 'all.sql');
            await p.run(['script', 'rowContext', '-o', file]);
            assert.deepEqual(await p.columns('MfAuthor'), [], 'nothing was applied');
            const sql = fs.readFileSync(file, 'utf8');
            for (const statement of sql.split('\n').filter(l => l.trim() && !l.startsWith('--')).join('\n').split(/;\s*\n/)) if (statement.trim()) await p.db.execute(statement);
            assert.deepEqual(await p.columns('MfAuthor'), ['id', 'name']);
            assert.deepEqual(await p.columns('MfBook'), ['author_id', 'id', 'isbn', 'pages', 'title']);
            assert.deepEqual(await p.applied(), p.files());
            assert.match(await p.run(['update-database', 'rowContext']), /up.to.date|No pending|0 pending|already/i);
        });

        await t.test('update-database-restart: every migration is taken back and applied again, and recorded', async () => {
            const refused = await p.run(['update-database-restart', 'rowContext'], { fails: true });
            assert.match(refused, /--force/);
            await p.db.execute(`INSERT INTO ${eng.quote('MfAuthor')} (${eng.quote('name')}) VALUES ('ann')`);
            await p.run(['update-database-restart', 'rowContext', '--force']);
            assert.deepEqual(await p.columns('MfBook'), ['author_id', 'id', 'isbn', 'pages', 'title']);
            assert.deepEqual(await p.applied(), p.files());
            assert.deepEqual(await p.db.query(`SELECT * FROM ${eng.quote('MfAuthor')}`), []);
        });

        await t.test('remove-migration: the snapshot is as it was before the migration', async () => {
            const [first, second, third] = p.files();
            await p.run(['remove-migration', 'rowContext'], { fails: true });
            await p.run(['remove-migration', 'rowContext', '--force']);
            assert.deepEqual(p.files(), [first, second]);
            assert.deepEqual(await p.applied(), [first, second]);
            assert.deepEqual(await p.columns('MfBook'), ['author_id', 'id', 'isbn', 'title']);
            let snapshot = JSON.parse(p.snapshot());
            assert.equal(snapshot.latestMigration, second);
            assert.ok(snapshot.schema.find(e => e.__name === 'MfAuthor').mail, 'what the third took away is there again');

            await p.run(['remove-migration', 'rowContext', '--force']);
            snapshot = JSON.parse(p.snapshot());
            assert.equal(snapshot.latestMigration, first);
            assert.deepEqual(snapshot.schema.map(e => e.__name), ['MfAuthor']);

            assert.doesNotMatch(await p.run(['add-migration', 'Again', 'rowContext']), /No changes/);
            await p.run(['update-database', 'rowContext']);
            assert.deepEqual(await p.columns('MfBook'), ['author_id', 'id', 'isbn', 'pages', 'title']);
            assert.notEqual(p.files().at(-1), third);
        });
    });
} });

/**
 * Generated migrations that change a relation, an index or both, there and back.
 *
 * Until 1.60.0
 *   - on MySQL a new database could not be made when a later migration adds an index
 *     to a table of an earlier one: the table came with it, and was given it twice;
 *   - a removed belongsTo() left its column in the table, on every engine;
 *   - a relation added later had ON DELETE CASCADE, whatever the class says;
 *   - with the key declared as a column too, removing both failed on SQLite and MySQL:
 *     the foreign key still needed the column;
 *   - on MySQL a string() that became a text() failed when its index went in the same migration;
 *   - belongsTo().index() made an index over a column that does not exist.
 *
 * Until 1.61.0 a foreign key that came to a column, went from it or got another rule was left to the
 * developer, with a comment in the migration or without one.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { engines } from './tables.js';
import { project, statementsOf } from './migrationProject.js';
import Database from 'better-sqlite3';
import { sqliteForeignKeys, sqliteDropForeignKeys } from '../../Migrations/sqliteForeignKeys.js';

/** The indexes with a name of ours, as `name(columns)`. */
const named = async (db, table) => (await db.database.listIndexes(table)).map(i => `${i.name}(${i.columns})${i.unique ? ' unique' : ''}`).filter(i => /^(idx|ux)_/.test(i)).sort();

/** The foreign keys of a table, as `column -> table, rule`. */
async function foreignKeys(eng, db, table) {
    if (eng.name === 'sqlite') return (await db.query(`PRAGMA foreign_key_list([${table}])`)).map(k => `${k.from} -> ${k.table}, ${k.on_delete}`).sort();
    const sql = eng.name === 'mysql'
        ? `SELECT k.COLUMN_NAME AS c, k.REFERENCED_TABLE_NAME AS t, r.DELETE_RULE AS d FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
           JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.TABLE_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
           WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = '${table}' AND k.REFERENCED_TABLE_NAME IS NOT NULL`
        : `SELECT a.attname AS c, p.relname AS t, CASE f.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'r' THEN 'RESTRICT' WHEN 'n' THEN 'SET NULL' ELSE 'NO ACTION' END AS d
           FROM pg_constraint f JOIN pg_class o ON o.oid = f.conrelid JOIN pg_class p ON p.oid = f.confrelid JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = f.conkey[1]
           WHERE f.contype = 'f' AND o.relname = '${table}'`;
    return (await db.query(sql)).map(k => `${k.c} -> ${k.t}, ${k.d}`).sort();
}

const author = `class GrAuthor { id(db){db.integer().primary().auto();} }`;
const book = (fields, indexes = []) => ({ GrAuthor: author, GrBook: `class GrBook {
    static compositeIndexes = ${JSON.stringify(indexes)};
    id(db){db.integer().primary().auto();} title(db){db.string(40).nullable();}
    ${fields}
}` });
const KEY = `author_id(db){db.integer().nullable();}`;
const AUTHOR = `Author(db){db.belongsTo('GrAuthor','author_id').nullable();}`;
const CASCADE = 'author_id -> GrAuthor, CASCADE';

/**
 * Each case: the models of the first migration, those of the second, and how the
 * table is before and after it. `row`: values that stay, there and back.
 */
const CASES = {
    'a relation goes': {
        before: book(AUTHOR), after: book(''),
        was: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
        is: { columns: ['id', 'title'], indexes: [], keys: [] },
    },
    'a relation comes': {
        before: book(''), after: book(AUTHOR),
        was: { columns: ['id', 'title'], indexes: [], keys: [] },
        is: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
    },
    'a relation and its own column go, with the indexes over it': {
        before: book(`${KEY.replace(';', '.index();')} Author(db){db.belongsTo('GrAuthor','author_id').nullable().stopCascadeOnDelete();}`, [{ columns: ['author_id', 'title'], unique: true, name: 'ux_author_title' }]), after: book(''),
        was: { columns: ['author_id', 'id', 'title'], indexes: ['idx_grbook_author_id(author_id)', 'ux_author_title(author_id,title) unique'], keys: ['author_id -> GrAuthor, SET NULL'] },
        is: { columns: ['id', 'title'], indexes: [], keys: [] },
    },
    'a relation comes with a rule of its own': {
        before: book(''), after: book(`${AUTHOR.replace(';', `.onDelete('restrict');`)} Editor(db){db.belongsTo('GrAuthor','editor_id').nullable().stopCascadeOnDelete();} Reader(db){db.belongsTo('GrAuthor','reader_id').nullable().excludeForeignKeyFromMigrations();}`),
        was: { columns: ['id', 'title'], indexes: [], keys: [] },
        is: { columns: ['author_id', 'editor_id', 'id', 'reader_id', 'title'], indexes: [], keys: ['author_id -> GrAuthor, RESTRICT', 'editor_id -> GrAuthor, SET NULL'] },
    },
    'a relation and its own column come': {
        before: book(''), after: book(`${KEY} ${AUTHOR}`),
        was: { columns: ['id', 'title'], indexes: [], keys: [] },
        is: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
    },
    'a relation takes another column': {
        before: book(AUTHOR), after: book(AUTHOR.replace('author_id', 'writer_id')),
        was: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
        is: { columns: ['id', 'title', 'writer_id'], indexes: [], keys: ['writer_id -> GrAuthor, CASCADE'] },
    },
    'an indexed text becomes a long one, without its indexes': {
        before: book(`code(db){db.string(40).nullable().index();} kind(db){db.string(40).nullable();}`, [{ columns: ['kind', 'code'], name: 'ux_kind_code' }]),
        after: book(`code(db){db.text().nullable();} kind(db){db.string(40).nullable();}`),
        was: { columns: ['code', 'id', 'kind', 'title'], indexes: ['idx_grbook_code(code)', 'ux_kind_code(kind,code)'], keys: [] },
        is: { columns: ['code', 'id', 'kind', 'title'], indexes: [], keys: [] },
    },
    'a relation goes, and its column stays': {
        before: book(`${AUTHOR} ${KEY}`), after: book(KEY), row: { author_id: 7 },
        was: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
        is: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [] },
    },
    'a relation comes to a column that is there': {
        before: book(KEY), after: book(`${KEY} ${AUTHOR}`), row: { author_id: 7 },
        was: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [] },
        is: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
    },
    'a relation gets another rule': {
        before: book(AUTHOR), after: book(AUTHOR.replace(';', `.onDelete('restrict');`)), row: { author_id: 7 },
        was: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
        is: { columns: ['author_id', 'id', 'title'], indexes: [], keys: ['author_id -> GrAuthor, RESTRICT'] },
    },
    'a relation keeps its column, without a foreign key': {
        before: book(AUTHOR), after: book(AUTHOR.replace(';', '.excludeForeignKeyFromMigrations();')), row: { author_id: 7 },
        was: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
        is: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [] },
    },
    'a relation gets another name': {
        before: book(AUTHOR), after: book(`${AUTHOR.replace('Author(', 'Writer(')} pages(db){db.integer().nullable();}`), row: { author_id: 7 },
        was: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
        is: { columns: ['author_id', 'id', 'pages', 'title'], indexes: [], keys: [CASCADE] },
    },
    'a relation gets an index': {
        before: book(AUTHOR), after: book(AUTHOR.replace(';', '.index();')),
        was: { columns: ['author_id', 'id', 'title'], indexes: [], keys: [CASCADE] },
        is: { columns: ['author_id', 'id', 'title'], indexes: ['idx_grbook_author_id(author_id)'], keys: [CASCADE] },
    },
    'a relation with an index goes': {
        before: book(AUTHOR.replace(';', '.index();')), after: book(''),
        was: { columns: ['author_id', 'id', 'title'], indexes: ['idx_grbook_author_id(author_id)'], keys: [CASCADE] },
        is: { columns: ['id', 'title'], indexes: [], keys: [] },
    },
    'a table gets indexes': {
        before: book(''), after: book(`code(db){db.string(40).nullable().index();}`, [{ columns: ['title', 'code'], unique: true, name: 'ux_title_code' }]),
        was: { columns: ['id', 'title'], indexes: [], keys: [] },
        is: { columns: ['code', 'id', 'title'], indexes: ['idx_grbook_code(code)', 'ux_title_code(title,code) unique'], keys: [] },
    },
};

// One after the other on an engine, which has one database here; the engines side by side.
describe('a generated migration that changes a relation or an index', { concurrency: true }, () => { for (const eng of engines('generated-migrations-relations')) {
    describe(eng.name, { ...eng.opts, concurrency: 1 }, () => { for (const [name, { before, after, was, is, row }] of Object.entries(CASES)) {
        test(name, async (t) => {
            const p = await project(t, eng, ['GrBook', 'GrAuthor'], before);
            const state = async () => ({ columns: await p.columns('GrBook'), indexes: await named(p.db, 'GrBook'), keys: await foreignKeys(eng, p.db, 'GrBook') });
            await p.run(['enable-migrations', 'rowContext']);
            await p.run(['add-migration', 'One', 'rowContext']);
            await p.run(['update-database', 'rowContext']);
            assert.deepEqual(await state(), was, 'the first migration');
            const values = Object.entries({ title: 'a', ...row });
            await p.db.execute(`INSERT INTO ${eng.quote('GrAuthor')} (${eng.quote('id')}) VALUES (7)`);
            await p.db.execute(`INSERT INTO ${eng.quote('GrBook')} (${values.map(([k]) => eng.quote(k))}) VALUES (${values.map(([, v]) => (typeof v === 'string' ? `'${v}'` : v))})`);
            const rows = async () => (await p.db.query(`SELECT * FROM ${eng.quote('GrBook')}`)).map(r => Object.fromEntries(values.map(([k]) => [k, r[k]])));
            const kept = [Object.fromEntries(values)];

            p.write(after);
            await p.run(['add-migration', 'Two', 'rowContext']);
            const file = path.join(p.dir, 'two.sql');
            await p.run(['script', 'rowContext', '-o', file]);
            for (const statement of statementsOf(eng, file)) await p.db.execute(statement);
            assert.deepEqual(await state(), is, 'the script');
            assert.deepEqual(await rows(), kept, 'the row, after the script');
            await p.run(['update-database-down', 'rowContext']);
            assert.deepEqual(await state(), was, 'down()');
            assert.deepEqual(await rows(), kept, 'the row, after down()');
            await p.run(['update-database', 'rowContext']);
            assert.deepEqual(await state(), is, 'up()');
            assert.deepEqual(await rows(), kept, 'the row, after up()');

            // A new database gets both, one after the other.
            for (const table of ['GrBook', 'GrAuthor', '_masterrecord_migrations']) await p.db.execute(`DROP TABLE ${eng.quote(table)}`);
            await p.run(['update-database', 'rowContext']);
            assert.deepEqual(await state(), is, 'a new database');
        });
    } });
} });

class GkOwner { id(db) { db.integer().primary().auto(); } }
class GkItem {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(40).nullable(); }
    owner_id(db) { db.integer().nullable().index(); }
    Owner(db) { db.belongsTo('GkOwner', 'owner_id').nullable(); }
    Second(db) { db.belongsTo('GkOwner', 'second_id').nullable(); }
}

for (const eng of engines('drop-column-with-a-key')) {
    test(`[${eng.name}] dropColumn() takes the foreign key of its column along, and no other`, eng.opts, async () => {
        const { db, migration } = await eng.open([GkOwner, GkItem]);
        await db.execute(`INSERT INTO ${eng.quote('GkOwner')} (${eng.quote('id')}) VALUES (1)`);
        await db.execute(`INSERT INTO ${eng.quote('GkItem')} (${eng.quote('name')}, ${eng.quote('owner_id')}, ${eng.quote('second_id')}) VALUES ('a', 1, 1)`);
        for (let i = 0; i < 2; i++) await migration.dropColumn({ tableName: 'GkItem', name: 'owner_id' });    // twice, as after a failed run
        assert.deepEqual(await foreignKeys(eng, db, 'GkItem'), ['second_id -> GkOwner, CASCADE']);
        assert.deepEqual((await db.query(`SELECT * FROM ${eng.quote('GkItem')}`)).map(r => ({ ...r })), [{ id: 1, name: 'a', second_id: 1 }]);
        await assert.rejects(() => db.execute(`INSERT INTO ${eng.quote('GkItem')} (${eng.quote('second_id')}) VALUES (99)`));
    });

    test(`[${eng.name}] an index that is there is not made again`, eng.opts, async () => {
        const { db, migration } = await eng.open([GkOwner, GkItem]);
        const before = await db.database.listIndexes('GkItem');
        await migration.createIndex({ tableName: 'GkItem', columnName: 'owner_id', indexName: true });
        for (let i = 0; i < 2; i++) await migration.createCompositeIndex({ tableName: 'GkItem', columns: ['name', 'owner_id'], indexName: 'ux_gk_name', unique: true });
        assert.deepEqual((await db.database.listIndexes('GkItem')).length, before.length + 1);
        assert.deepEqual(await named(db, 'GkItem'), ['idx_gkitem_owner_id(owner_id)', 'ux_gk_name(name,owner_id) unique']);
    });
}

describe('SQLite: a foreign key in the text of a table', () => {
    const table = (keys) => `CREATE TABLE T (id INTEGER PRIMARY KEY, a INTEGER, "b" INTEGER REFERENCES P(id), note TEXT DEFAULT ', FOREIGN KEY (a)'${keys})`;
    const made = (keys) => {
        const db = new Database(':memory:');
        db.exec(`CREATE TABLE P (id INTEGER PRIMARY KEY); INSERT INTO P VALUES (1); ${table(keys)}; INSERT INTO T (a, b) VALUES (1, 1);`);
        return db;
    };
    const text = (db) => db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'T'").get().sql;

    for (const [name, keys, left] of [
        ['without a name', ', FOREIGN KEY (a) REFERENCES P(id) ON DELETE CASCADE', ''],
        ['between others', ', CONSTRAINT c1 CHECK (id > 0), FOREIGN KEY ([a]) REFERENCES P(id), CONSTRAINT "f2" FOREIGN KEY (b) REFERENCES P(id)', ', CONSTRAINT c1 CHECK (id > 0), CONSTRAINT "f2" FOREIGN KEY (b) REFERENCES P(id)'],
    ]) test(`one ${name} goes by editing the text, and nothing else changes`, () => {
        const db = made(keys);
        sqliteDropForeignKeys(db, 'T', sqliteForeignKeys(db, 'T').filter(key => key.columns.includes('a')));
        assert.equal(text(db), table(left));
        db.exec('ALTER TABLE T DROP COLUMN a');
        assert.deepEqual(db.prepare('SELECT * FROM T').all(), [{ id: 1, b: 1, note: ', FOREIGN KEY (a)' }]);
        assert.throws(() => db.exec('UPDATE T SET b = 99'), /FOREIGN KEY/);
        assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
        assert.equal(db.pragma('writable_schema', { simple: true }), 0);
        db.close();
    });

    test('one in the definition of its column needs nothing', () => {
        const db = made('');
        assert.deepEqual(sqliteForeignKeys(db, 'T'), []);
        assert.deepEqual(sqliteForeignKeys(db, 'None'), []);
        db.close();
    });
});

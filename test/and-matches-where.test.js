/**
 * A condition means the same in .and() as in .where() on SQLite.
 *
 *   ctx.Usage.where('r => r.project_id == $$', 1).and('r => r.metric.any($$)', ['a', 'b'])
 *
 * Before this fix SQLite's buildAnd wrote .any() as `metric IN '(?, ?)'`, which
 * SQLite reads as a table name ("no such table: (?, ?)"), for toList(), count()
 * and groupBy().aggregate() alike. It also skipped `||` groups and bare-field
 * null checks. MySQL and PostgreSQL already wrote the IN list.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.master = 'andwhere';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(__dirname, 'fixtures', 'and-where');
const envDir = path.join(fixturesDir, 'config', 'environments');
const dbDir = path.join(fixturesDir, 'db');
const dbFile = path.join(dbDir, 'andwherectx.sqlite');

fs.mkdirSync(envDir, { recursive: true });
fs.mkdirSync(dbDir, { recursive: true });
if (fs.existsSync(dbFile)) fs.rmSync(dbFile);

fs.writeFileSync(
    path.join(envDir, 'env.andwhere.json'),
    JSON.stringify({ AndWhereCtx: { type: 'better-sqlite3', connection: dbDir + path.sep } })
);

const { default: context } = await import('../context.js');

class Usage {
    id(db) { db.integer().primary().auto(); }
    project_id(db) { db.integer(); }
    metric(db) { db.string(); }
    team(db) { db.string().nullable(); }
    value(db) { db.integer(); }
}

class AndWhereCtx extends context {
    constructor() {
        super();
        this.env(envDir);
        this.dbset(Usage);
    }
}

const ctx = new AndWhereCtx();
ctx._SQLEngine.db.exec(`
    CREATE TABLE IF NOT EXISTS Usage (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, metric TEXT, team TEXT, value INTEGER);
    DELETE FROM Usage;
    INSERT INTO Usage (project_id, metric, team, value) VALUES
        (1, 'a', 'red', 1), (1, 'b', NULL, 2), (1, 'c', 'red', 4), (2, 'a', 'blue', 8);
`);

const ids = (rows) => rows.map((r) => r.id).sort((x, y) => x - y);
const scoped = () => ctx.Usage.where('r => r.project_id == $$', 1);

test('.any() in and(): toList', async () => {
    assert.deepEqual(ids(await scoped().and('r => r.metric.any($$)', ['a', 'b']).toList()), [1, 2]);
});

test('.any() in and(): a comma-separated string', async () => {
    assert.deepEqual(ids(await scoped().and('r => r.metric.any($$)', 'a,c').toList()), [1, 3]);
});

test('.any() in and(): count', async () => {
    assert.equal(await scoped().and('r => r.metric.any($$)', ['a', 'b']).count(), 2);
});

test('.any() in and(): groupBy().aggregate()', async () => {
    const rows = await scoped().and('r => r.metric.any($$)', ['a', 'b']).groupBy('r => r.metric').aggregate({ total: ['sum', 'value'] });
    assert.deepEqual(rows, [{ metric: 'a', total: 1 }, { metric: 'b', total: 2 }]);
});

test('.any() in and() beside another parameter keeps the order', async () => {
    const rows = await scoped().and('r => r.metric.any($$) && r.value >= $$', ['a', 'b', 'c'], 2).toList();
    assert.deepEqual(ids(rows), [2, 3]);
});

test('an || group in and() is one parenthesised condition', async () => {
    const rows = await scoped().and('r => r.metric == $$ || r.metric == $$', 'a', 'c').toList();
    assert.deepEqual(ids(rows), [1, 3]);
});

test('== null and != null in and()', async () => {
    assert.deepEqual(ids(await scoped().and('r => r.team == null').toList()), [2]);
    assert.deepEqual(ids(await scoped().and('r => r.team != null').toList()), [1, 3]);
});

test('the same condition gives the same rows in where() and in and()', async () => {
    const viaWhere = await ctx.Usage.where('r => r.metric.any($$) && r.project_id == $$', ['a', 'b'], 1).toList();
    const viaAnd = await scoped().and('r => r.metric.any($$)', ['a', 'b']).toList();
    assert.deepEqual(ids(viaAnd), ids(viaWhere));
});

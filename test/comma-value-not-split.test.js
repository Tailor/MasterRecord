/**
 * A string value with a comma is one value, except as the argument of .any().
 *
 *   ctx.Company.where('c => c.name == $$', 'Acme, Inc.')   // one row, name = 'Acme, Inc.'
 *   ctx.Company.where('c => c.id.any($$)', '1,2')          // IN (1, 2), as before
 *
 * Before this fix every $$ string with a comma was split into an IN-list, so
 * `==` failed with "Too many parameter values" or matched the wrong rows,
 * and apps fell back to raw SQL for anything a person typed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.master = 'commavalue';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(__dirname, 'fixtures', 'comma-value');
const envDir = path.join(fixturesDir, 'config', 'environments');
const dbDir = path.join(fixturesDir, 'db');
const dbFile = path.join(dbDir, 'commactx.sqlite');

fs.mkdirSync(envDir, { recursive: true });
fs.mkdirSync(dbDir, { recursive: true });
if (fs.existsSync(dbFile)) fs.rmSync(dbFile);

fs.writeFileSync(
    path.join(envDir, 'env.commavalue.json'),
    JSON.stringify({ CommaCtx: { type: 'better-sqlite3', connection: dbDir + path.sep } })
);

const { default: context } = await import('../context.js');

class Company {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    city(db) { db.string(); }
}

class CommaCtx extends context {
    constructor() {
        super();
        this.env(envDir);
        this.dbset(Company);
    }
}

const ctx = new CommaCtx();
ctx._SQLEngine.db.exec(`
    CREATE TABLE IF NOT EXISTS Company (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, city TEXT);
    DELETE FROM Company;
    INSERT INTO Company (name, city) VALUES ('Acme, Inc.', 'Berlin'), ('Acme', 'Paris'), ('Inc.', 'Rome'), ('Globex', 'Berlin');
`);

test('== with a comma in the value matches that one value', async () => {
    const rows = await ctx.Company.where('c => c.name == $$', 'Acme, Inc.').toList();
    assert.deepEqual(rows.map((r) => r.name), ['Acme, Inc.']);
});

test('!= with a comma in the value excludes only that value', async () => {
    const rows = await ctx.Company.where('c => c.name != $$', 'Acme, Inc.').toList();
    assert.deepEqual(rows.map((r) => r.name).sort(), ['Acme', 'Globex', 'Inc.']);
});

test('a comma value beside another parameter keeps both in order', async () => {
    const rows = await ctx.Company.where('c => c.name == $$ && c.city == $$', 'Acme, Inc.', 'Berlin').toList();
    assert.deepEqual(rows.map((r) => r.name), ['Acme, Inc.']);
    const none = await ctx.Company.where('c => c.city == $$ && c.name == $$', 'Paris', 'Acme, Inc.').toList();
    assert.deepEqual(none, []);
});

test('and() with a comma value', async () => {
    const rows = await ctx.Company.where('c => c.city == $$', 'Berlin').and('c => c.name == $$', 'Acme, Inc.').toList();
    assert.deepEqual(rows.map((r) => r.name), ['Acme, Inc.']);
});

test('.any() still reads a comma-separated string as a list', async () => {
    const rows = await ctx.Company.where('c => c.city.any($$)', 'Paris,Rome').toList();
    assert.deepEqual(rows.map((r) => r.name).sort(), ['Acme', 'Inc.']);
});

test('.any() with an array, and a comma value in the same query', async () => {
    const rows = await ctx.Company.where('c => c.city.any($$) && c.name == $$', ['Berlin', 'Rome'], 'Acme, Inc.').toList();
    assert.deepEqual(rows.map((r) => r.name), ['Acme, Inc.']);
});

test('count() with a comma value', async () => {
    assert.equal(await ctx.Company.where('c => c.name == $$', 'Acme, Inc.').count(), 1);
});

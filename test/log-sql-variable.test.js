/**
 * LOG_SQL=true alone prints every statement. A statement has the level 'debug',
 * and until 1.54.1 the level stayed 'info', so nothing was printed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'masterrecord-log-sql-'));
process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const program = (extra = '') => `
import context from ${JSON.stringify(new URL('../context.js', import.meta.url).href)};
import { configureLogging, getLoggingConfig } from ${JSON.stringify(new URL('../logging.js', import.meta.url).href)};
class Row { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class Db extends context { constructor() { super(); this.env({ type: 'better-sqlite3', connection: ${JSON.stringify(path.join(folder, 'log.sqlite'))} }); this.dbset(Row); } }
${extra}
const db = new Db();
await db._ensureReady();
await db.query("SELECT 'secret' AS found WHERE 1 = ?", [1]);
console.log('level=' + getLoggingConfig().level);
process.exit(0);`;
const run = (env, extra) => {
    const { LOG_SQL, ...rest } = process.env;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', program(extra)], { cwd: root, env: { ...rest, ...env }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout + r.stderr;
};

test('LOG_SQL=true prints the statements, without their values', () => {
    const out = run({ LOG_SQL: 'true' });
    assert.match(out, /masterrecord:sql[^\n]*SELECT 'secret' AS found/);
    assert.match(out, /params: \[ '\?' \]/);
    assert.match(out, /level=debug/);
});

test('configureLogging({ logSql: true }) does the same', () => {
    assert.match(run({}, 'configureLogging({ logSql: true });'), /SELECT 'secret' AS found/);
});

test('without it nothing is printed, and a level that was asked for stays', () => {
    const quiet = run({});
    assert.doesNotMatch(quiet, /AS found/);
    assert.match(quiet, /level=info/);
    assert.doesNotMatch(run({ LOG_SQL: 'true' }, `configureLogging({ level: 'warn' });`), /AS found/);
});

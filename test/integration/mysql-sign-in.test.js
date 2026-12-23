/**
 * Signing in to MySQL with a password and no TLS.
 *
 * MySQL 8's default (caching_sha2_password) encrypts the password with the server's RSA key the first time a user
 * signs in. mysql2 3.26.0 and later take that key from the server only when `allowPublicKeyRetrieval` is on, or use the
 * one in `serverPublicKey`. A context has to pass both on, or TLS is the only way in.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mysqlTarget } from './engineTargets.js';

process.env.MR_SILENT_MIGRATIONS = 'true';
process.env.master = process.env.master || 'test';
const { default: context } = await import('../../context.js');
const { default: MySQLAsyncClient } = await import('../../mySQLConnect.js');
after(() => context.closeAll());

test('the options for the server key reach mysql2 only when they are set', () => {
    const base = { user: 'me', password: 'x', database: 'd' };
    const plain = new MySQLAsyncClient(base).config;
    assert.equal('allowPublicKeyRetrieval' in plain || 'serverPublicKey' in plain, false, 'mysql2 keeps its own default');
    const set = new MySQLAsyncClient({ ...base, allowPublicKeyRetrieval: true, serverPublicKey: 'pem' }).config;
    assert.deepEqual([set.allowPublicKeyRetrieval, set.serverPublicKey], [true, 'pem']);
});

const target = mysqlTarget();
const opts = { skip: target ? false : 'set MR_TEST_MYSQL_URL to run', timeout: 20000 };
const PASSWORD = 'local-trust';

/** Sign in as a user the server has not seen yet: it keeps the password of one that has signed in, and then needs no key. */
async function signIn(admin, name, options) {
    const { allowPublicKeyRetrieval, ...server } = target;
    await admin.query(`DROP USER IF EXISTS '${name}'@'%'`);
    await admin.query(`CREATE USER '${name}'@'%' IDENTIFIED WITH caching_sha2_password BY '${PASSWORD}'`);
    const Signed = class extends context { constructor() { super(); this.env({ ...server, database: 'information_schema', user: name, password: PASSWORD, ...options }); } };
    const log = console.error; console.error = () => {};
    const ctx = new Signed();
    try {
        await ctx._ensureReady();
        return (await ctx.query('SELECT 1 AS one'))[0].one;
    } finally {
        console.error = log;
        await ctx.close();
        await admin.query(`DROP USER '${name}'@'%'`);
    }
}
async function openAdmin() {
    const Admin = class extends context { constructor() { super(); this.env(target); } };
    const admin = new Admin();
    await admin._ensureReady();
    return admin;
}

test('[mysql] allowPublicKeyRetrieval lets a password sign in without TLS', opts, async () => {
    assert.equal(await signIn(await openAdmin(), 'mr_key_asked', { allowPublicKeyRetrieval: true }), 1);
});

test('[mysql] serverPublicKey does too, without asking the server for its key', opts, async () => {
    const admin = await openAdmin();
    const [row] = await admin.query("SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'");
    assert.equal(await signIn(admin, 'mr_key_given', { serverPublicKey: row.Value }), 1);
});

test('[mysql] without either, the sign-in is refused and the error names both options', opts, async () => {
    await assert.rejects(signIn(await openAdmin(), 'mr_key_none', {}), /serverPublicKey[\s\S]*allowPublicKeyRetrieval/);
});

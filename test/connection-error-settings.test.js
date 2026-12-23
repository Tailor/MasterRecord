/**
 * The error about a missing database name names the settings that were given,
 * without the values of the secret ones. Until 1.54.1 `error.context` had the
 * password, and an error ends in a log.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import context from '../context.js';

for (const type of ['mysql', 'postgres']) {
    test(`[${type}] a missing database name does not give the password away`, async () => {
        const settings = { type, host: '127.0.0.1', port: 1, user: 'app', password: 'not-for-a-log', ssl: { key: 'not-for-a-log either' } };
        class Shop extends context {
            constructor() { super(); this.env(settings); }
        }
        let error;
        try { const db = new Shop(); await db._initPromise; } catch (e) { error = e; }
        assert.ok(error, 'it is an error');
        assert.match(error.message, /database/i);
        const shown = JSON.stringify([error.message, error.context]);
        assert.ok(!shown.includes('not-for-a-log'), shown);
        if (type === 'mysql') assert.deepEqual(
            { ...error.context.providedConfig },
            { ...error.context.providedConfig, host: '127.0.0.1', user: 'app', password: '***', ssl: '***' });
    });
}

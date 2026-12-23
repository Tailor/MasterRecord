/** Migrations/snapshotUndo.js: from the snapshot after a migration and the line in its file, back to the snapshot before it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotBefore, undoLine } from '../Migrations/snapshotUndo.js';

const column = (name, more = {}) => ({ name, type: 'string', nullable: false, ...more });
const table = (name, ...columns) => ({ __name: name, ...Object.fromEntries(columns.map(c => [c.name, c])) });
const snapshot = (latestMigration, schema, seedData = {}) => ({ contextLocation: '../../ctx.js', migrationFolder: '.', schema, seedData, seedConfig: {}, latestMigration });

const A = table('A', column('id'), column('name'), column('value', { default: 'x' }));
const cases = {
    'a table in front of the others': [[A], [table('New', column('id')), A]],
    'a table taken away from the middle': [[A, table('B', column('id')), table('C', column('id'))], [A, table('C', column('id'))]],
    'tables in another order': [[A, table('B', column('id'))], [table('B', column('id')), A]],
    'a column taken away, a column added, one changed': [[A], [table('A', column('id'), column('name', { nullable: true, unique: true }), column('more'))]],
    'a list inside a table': [[{ ...A, __compositeIndexes: [{ name: 'one', columns: ['id', 'name'] }] }], [{ ...A, __compositeIndexes: [{ name: 'two', columns: ['name'] }, { name: 'three', columns: ['id'] }] }]],
};

for (const [name, [before, after]] of Object.entries(cases)) test(name, () => {
    const from = snapshot('1_first_migration.js', before, { A: [{ id: 1, name: 'line\nbreak \u2028 and */ // more' }] });
    const to = snapshot('2_second_migration.js', after, { A: [{ id: 1, name: 'other' }, { id: 2 }] });
    const source = `class second {}\nexport default second;\n${undoLine(from, to)}`;
    assert.equal(source.split(/[\n\u2028\u2029]/).filter(l => l.trim()).length, 3, 'one line, wherever a comment can end');
    // The same text, so that git shows no change.
    assert.equal(JSON.stringify(snapshotBefore(to, '2_second_migration.js', source)), JSON.stringify(from));
});

test('only what differs is kept', () => {
    const many = Array.from({ length: 200 }, (_, i) => table(`T${i}`, column('id'), column('name')));
    const line = undoLine(snapshot('1_a_migration.js', many), snapshot('2_b_migration.js', [...many.slice(0, 50), table('New', column('id')), ...many.slice(50)]));
    assert.ok(line.length < 2500, `${line.length} characters`);
});

test('a migration without the line, or a snapshot that moved on, is left alone', () => {
    const from = snapshot('1_a_migration.js', [A]), to = snapshot('2_b_migration.js', []);
    assert.equal(snapshotBefore(to, '2_b_migration.js', 'export default class {}'), null);
    assert.equal(snapshotBefore({ ...to, latestMigration: '3_c_migration.js' }, '2_b_migration.js', undoLine(from, to)), null);
});

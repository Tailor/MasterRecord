/**
 * What stands on the right side of a condition, and in take() and orderBy().
 *
 * Until 1.54.1 some of these were read as something else, without an error:
 * a JavaScript variable as the text of its name, `true` as the text 'true'
 * (on MySQL that is 0, so `== true` found the rows that are false), nothing
 * in take() as 0, and orderBy('name') not at all on PostgreSQL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class CvRow {
    id(db) { db.integer().primary().auto(); }
    level(db) { db.integer(); }
    name(db) { db.string(); }
    open(db) { db.boolean(); }
}
class CvNote {
    id(db) { db.integer().primary().auto(); }
    row_id(db) { db.integer(); }
    pinned(db) { db.boolean(); }
}
const ROWS = [
    { level: 1, name: 'b', open: true },
    { level: 2, name: 'true', open: false },
    { level: 3, name: 'min', open: true },
    { level: 4, name: "it's, a", open: false },
];

for (const eng of engines('condition-values')) {
    const start = async () => {
        const { db } = await eng.open([CvRow, CvNote]);
        await db.CvRow.insert(ROWS);
        return db;
    };
    const levels = async (query) => (await query.toList()).map(r => r.level).sort();

    test(`[${eng.name}] a word that is no value is refused in a condition`, eng.opts, async () => {
        const db = await start();
        const min = 2;
        const user = { level: 2 };
        for (const [written, word] of [
            [r => r.level < min, 'min'],
            [r => r.level >= user.level, 'user.level'],
            [r => r.open == true && r.level != min, 'min'],
            [r => r.name == undefined, 'undefined'],
            [r => !(r.name == min), 'min'],
            [r => r.name.like(min), 'min'],
            [r => r.level.any(min), 'min'],
            ['r => r.level.any(1, min)', 'min'],
        ]) {
            for (const method of ['where', 'and']) {
                assert.throws(() => db.CvRow[method](written), (e) => {
                    assert.ok(e instanceof Error);
                    assert.ok(e.message.includes(`'${word}'`) && e.message.includes('$$'), e.message);
                    return true;
                }, `${method}(${written})`);
            }
        }
        assert.equal(await db.CvRow.count(), ROWS.length, 'the next query is not touched by a refused one');
    });

    test(`[${eng.name}] executeDelete() with a variable in its condition deletes nothing`, eng.opts, async () => {
        const db = await start();
        const min = 2;
        await assert.rejects(async () => db.CvRow.where(r => r.level < min).executeDelete(), /'min'/);
        assert.equal(await db.CvRow.count(), ROWS.length);
    });

    test(`[${eng.name}] values written in the condition still work`, eng.opts, async () => {
        const db = await start();
        const where = (q, ...args) => levels(db.CvRow.where(q, ...args));
        assert.deepEqual(await where(r => r.level < 3), [1, 2]);
        assert.deepEqual(await where('r => r.level > -1 && r.level != 4'), [1, 2, 3]);
        assert.deepEqual(await where("r => r.name == 'min'"), [3]);
        assert.deepEqual(await where('r => r.name == "min"'), [3]);
        assert.deepEqual(await where('r => r.name == ""'), []);
        assert.deepEqual(await where("r => r.name.like('m%')"), [3]);
        assert.deepEqual(await where("r => r.name.any('min', 'b')"), [1, 3]);
        assert.deepEqual(await where('r => r.level.any(1, 2)'), [1, 2]);
        assert.deepEqual(await where('r => r.name == null'), []);
        assert.deepEqual(await where('r => r.level == r.id'), [1, 2, 3, 4]);
        assert.deepEqual(await where('r => r.level < $$', 2), [1]);
        assert.deepEqual(await where('r => r.name == $$', "it's, a"), [4]);
        assert.deepEqual(await where('r => r.level.any($$)', [1, 3]), [1, 3]);
        assert.deepEqual(await where('r => $$.includes(r.level)', []), []);
    });

    test(`[${eng.name}] true and false in a condition mean what the column holds`, eng.opts, async () => {
        const db = await start();
        const where = (q) => levels(db.CvRow.where(q));
        assert.deepEqual(await where(r => r.open == true), [1, 3]);
        assert.deepEqual(await where(r => r.open === true), [1, 3]);
        assert.deepEqual(await where(r => r.open == false), [2, 4]);
        assert.deepEqual(await where(r => r.open != true), [2, 4]);
        assert.deepEqual(await where(r => !(r.open == true)), [2, 4]);
        assert.deepEqual(await levels(db.CvRow.where(r => r.level > 1).and(r => r.open == true)), [3]);
        assert.deepEqual(await where(r => r.name == true), [2], "a column of text holds 'true'");
        assert.equal(await db.CvRow.where(r => r.open == true).count(), 2);

        const [first] = await db.CvRow.orderBy(r => r.id).toList();
        await db.CvNote.insert([{ row_id: first.id, pinned: true }, { row_id: first.id, pinned: false }]);
        const joined = await db.CvNote.join(db.CvRow.where(r => r.open == true), 'n => n.row_id', 'r => r.id').where('n => n.pinned == false').pick('n => n.id').toList();
        assert.equal(joined.length, 1, 'in a join');

        assert.equal(await db.CvRow.where(r => r.open == false).executeDelete(), 2);
        assert.deepEqual(await levels(db.CvRow), [1, 3]);
    });

    test(`[${eng.name}] take() needs a number; skip() without one skips nothing`, eng.opts, async () => {
        const db = await start();
        for (const nothing of [undefined, null, '']) {
            assert.throws(() => db.CvRow.take(nothing), /take\(\) requires a non-negative integer/, String(nothing));
            assert.equal((await db.CvRow.orderBy(r => r.id).skip(nothing).toList()).length, 4);
        }
        assert.equal((await db.CvRow.take(0).toList()).length, 0);
        assert.equal((await db.CvRow.take('2').toList()).length, 2);
    });

    test(`[${eng.name}] orderBy() and orderByDescending() take the name of a column`, eng.opts, async () => {
        const db = await start();
        const names = async (q) => (await q.toList()).map(r => r.name);
        assert.deepEqual(await names(db.CvRow.where(r => r.level < 4).orderBy('name')), ['b', 'min', 'true']);
        assert.deepEqual(await names(db.CvRow.where(r => r.level < 4).orderByDescending('name')), ['true', 'min', 'b']);
        assert.deepEqual(await names(db.CvRow.orderBy('open').thenBy('name').take(2)), ["it's, a", 'true']);
        assert.deepEqual(await names(db.CvRow.orderByDescending('level').take(1)), ["it's, a"]);
        assert.deepEqual(await names(db.CvRow.where('x => x.level > 1').orderBy('level').take(1)), ['true']);
        for (const wrong of ['name DESC', 'name, level', '1; DROP TABLE CvRow', '']) {
            assert.throws(() => db.CvRow.orderBy(wrong), /orderBy\(\) takes a lambda/, wrong);
        }
    });

    test(`[${eng.name}] a JavaScript function in a condition throws an Error`, eng.opts, async () => {
        const db = await start();
        assert.throws(() => db.CvRow.where(r => r.name.toLowerCase() == 'b'), (e) => e instanceof Error && /name\.toLowerCase/.test(e.message));
        assert.throws(() => db.CvRow.where('r => r.name.startsWith($$)', 'b'), (e) => e instanceof Error && /name\.startsWith/.test(e.message));
    });
}

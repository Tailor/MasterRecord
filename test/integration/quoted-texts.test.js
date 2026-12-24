/**
 * A text that stands in the lambda itself means what it means in JavaScript, whatever is in it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class QtWord {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    n(db) { db.integer(); }
}
class QtUse {
    id(db) { db.integer().primary().auto(); }
    word_id(db) { db.integer(); }
    kind(db) { db.string(); }
}

const NAMES = ['a.b', 'x', "it's", 'US$', 'C:\\temp', '$$', 'p.name.any(1)', 'say "hi"', 'tab\there', '50%', '?', '$1', 'a, b', 'null', 'true', 'a  b'];

async function seeded(eng) {
    const { db } = await eng.open([QtWord, QtUse]);
    await db.QtWord.insert(NAMES.map((name, i) => ({ name, n: i + 1 })));
    await db.QtUse.insert(NAMES.map((_, i) => ({ word_id: i + 1, kind: 'k' })));
    db.clearChangeTracker();
    const names = async (text, ...args) => (await db.QtWord.where(text, ...args).orderBy((p) => p.id).toList()).map((w) => w.name);
    return { db, names };
}

for (const eng of engines('quoted-texts')) {
    test(`[${eng.name}] escapes, quotes and backslashes in a quoted text`, eng.opts, async () => {
        const { names } = await seeded(eng);
        assert.deepEqual(await names((p) => p.name == 'it\'s'), ["it's"]);
        assert.deepEqual(await names((p) => p.name == "it's"), ["it's"]);
        assert.deepEqual(await names("p => p.name == 'it''s'"), ["it's"]);
        assert.deepEqual(await names((p) => p.name == 'C:\\temp'), ['C:\\temp']);
        assert.deepEqual(await names((p) => p.name == 'tab\there'), ['tab\there']);
        assert.deepEqual(await names((p) => p.name == "say \"hi\""), ['say "hi"']);
        assert.deepEqual(await names((p) => p.name.any('it\'s', 'C:\\temp')), ["it's", 'C:\\temp']);
        assert.deepEqual(await names((p) => p.name.any("a.b", "x")), ['a.b', 'x']);
        assert.deepEqual(await names((p) => p.name.like('%\'s')), ["it's"]);
        assert.deepEqual(await names("p => p.name.like('50\\%')"), ['50%']);
    });

    test(`[${eng.name}] a quoted text never becomes SQL`, eng.opts, async () => {
        const { names } = await seeded(eng);
        assert.deepEqual(await names((p) => p.name == '\' OR 1=1 -- '), []);
        assert.deepEqual(await names((p) => p.name.any('\') OR 1=1 -- ')), []);
        assert.deepEqual(await names((p) => p.name == 'x\\' || p.name == ' OR 1=1 -- '), []);
    });

    test(`[${eng.name}] a dot in the text of like() and any()`, eng.opts, async () => {
        const { names } = await seeded(eng);
        assert.deepEqual(await names((p) => p.name.like('a.b')), ['a.b']);
        assert.deepEqual(await names((p) => p.name.like('%.b') || p.name == 'x'), ['a.b', 'x']);
        assert.deepEqual(await names((p) => p.name.any('a.b')), ['a.b']);
    });

    test(`[${eng.name}] a quoted text that looks like a part of a condition`, eng.opts, async () => {
        const { names } = await seeded(eng);
        assert.deepEqual(await names((p) => p.name == 'p.name.any(1)'), ['p.name.any(1)']);
        assert.deepEqual(await names((p) => p.name == 'p.name.any(1)' || p.n.any(1, 2)), ['a.b', 'x', 'p.name.any(1)']);
        assert.deepEqual(await names((p) => p.name == 'US$'), ['US$']);
        assert.deepEqual(await names((p) => p.name == 'US$' && p.n == $$, 4), ['US$']);
        assert.deepEqual(await names((p) => p.name == '$$' && p.n == $$, 6), ['$$']);
        assert.deepEqual(await names((p) => p.name == '?' && p.n == $$, 11), ['?']);
        assert.deepEqual(await names((p) => p.name.any('$1', $$), 'x'), ['x', '$1']);
        assert.deepEqual(await names((p) => p.name.any('a, b')), ['a, b']);
        assert.deepEqual(await names((p) => p.name == 'null' || p.name == 'true'), ['null', 'true']);
    });

    test(`[${eng.name}] a quoted text in a subquery and in a join is left as it is`, eng.opts, async () => {
        const { db } = await seeded(eng);
        const uses = async (words) => (await db.QtUse.where((u) => u.kind == $$ && u.word_id.any($$), 'k', words.select((w) => w.id)).orderBy((u) => u.id).toList()).map((u) => u.word_id);
        assert.deepEqual(await uses(db.QtWord.where((w) => w.name == '$1' || w.name == $$, 'x')), [2, 12]);
        assert.deepEqual(await uses(db.QtWord.where((w) => w.name == 'a  b')), [16]);

        const joined = await db.QtUse.where((u) => u.kind == $$, 'k').join(db.QtWord.where((w) => w.name == '$1'), (u) => u.word_id, (w) => w.id)
            .where((u) => u.word_id == $$, 12).pick((u) => u.word_id).toList();
        assert.deepEqual(joined, [{ word_id: 12 }]);
    });
}

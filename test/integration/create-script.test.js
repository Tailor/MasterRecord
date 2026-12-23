/** generateCreateScript() is what ensureCreated() runs. Until 1.56.0 it had the tables only, without their indexes and, on MySQL and PostgreSQL, without their foreign keys. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class CsBook {
    static compositeIndexes = [{ columns: ['title', 'year'], name: 'ux_cs_title_year', unique: true }];
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(80); }
    year(db) { db.integer().index('ix_cs_year'); }
    Shelf(db) { db.belongsTo('CsShelf', 'shelf_id'); }
}
class CsShelf {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(40).index(); }
}

/** `column -> table on delete` of every foreign key of a table. */
async function foreignKeys(eng, db, table) {
    const rows = eng.name === 'sqlite' ? (await db.query(`PRAGMA foreign_key_list(${table})`)).map(k => ({ col: k.from, ref: k.table, rule: k.on_delete }))
        : eng.name === 'mysql' ? await db.query(`SELECT k.column_name AS col, k.referenced_table_name AS ref, r.delete_rule AS rule
              FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name
              WHERE k.table_schema = DATABASE() AND k.table_name = ? AND k.referenced_table_name IS NOT NULL`, [table])
        : await db.query(`SELECT a.attname AS col, c.confrelid::regclass::text AS ref, c.confdeltype AS rule FROM pg_constraint c
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1] WHERE c.contype = 'f' AND c.conrelid = $1::regclass`, [`"${table}"`]);
    return rows.map(r => `${r.col} -> ${r.ref} ${r.rule}`).sort();
}

for (const eng of engines('create-script')) {
    test(`[${eng.name}] generateCreateScript() makes the tables, their indexes and their foreign keys`, eng.opts, async () => {
        const { db } = await eng.open([CsShelf, CsBook]);
        const shape = async () => {
            const out = {};
            for (const table of ['CsShelf', 'CsBook']) out[table] = {
                columns: (await db._SQLEngine.getTableInfo(table)).map(c => c.name || c.COLUMN_NAME).sort(),
                indexes: (await db.database.listIndexes(table)).map(i => `${i.name}(${i.columns})${i.unique ? ' unique' : ''}`).sort(),
                keys: await foreignKeys(eng, db, table),
            };
            return out;
        };
        const made = await shape();
        assert.ok(made.CsBook.indexes.some(i => i.startsWith('ux_cs_title_year')) && made.CsBook.keys.length === 1);
        const sql = await db.database.generateCreateScript();
        assert.deepEqual(await shape(), made, 'nothing was run');
        for (const table of ['CsBook', 'CsShelf']) await db.execute(`DROP TABLE ${eng.quote(table)}`);
        for (const statement of sql.split(/;\s*(?:\n|$)/)) if (statement.trim()) await db.execute(statement);
        assert.deepEqual(await shape(), made);
    });

    test(`[${eng.name}] a table that names a later one has its foreign key after both`, eng.opts, async () => {
        const { db } = await eng.open([CsShelf, CsBook]);
        db.__entities.reverse();
        const sql = await db.database.generateCreateScript();
        for (const table of ['CsBook', 'CsShelf']) await db.execute(`DROP TABLE ${eng.quote(table)}`);
        for (const statement of sql.split(/;\s*(?:\n|$)/)) if (statement.trim()) await db.execute(statement);
        assert.equal((await foreignKeys(eng, db, 'CsBook')).length, 1);
    });
}

// The tables a script makes, for the migrations that come after them.
//
// A script is written without running it. A migration asks which tables and
// columns there are before it changes them, and the answer must be what the
// statements before it leave behind, not what the database has now. So these
// classes read the statements a migration gives, and answer from them. What the
// statements did not touch is read from the database.

import tools from '../Tools.js';
import { tokenize, syntaxOf, notNullRanges, mysqlDefinitionWithNull, mysqlColumnLine } from './dropNotNull.js';
import { foreignKeysOf, sqliteForeignKeys } from './sqliteForeignKeys.js';
import { targetIn } from './foreignKeys.js';
import { sqliteTable } from './sqliteRebuild.js';
import { expressionIn } from './indexKeys.js';
import { checksOf, clausesOf, columnsOf, isAuto, mysqlChecks, nameOfCheck, postgresObjects, withNames } from './checks.js';

/** The tokens of a statement; [] when it cannot be read. */
function tokensOf(sql, dialect) {
    try { return tokenize(String(sql), syntaxOf(dialect)); } catch { return []; }
}

const isPunct = (t, value) => !!t && t.kind === 'punct' && t.value === value;
const isWord = (t, ...words) => !!t && t.kind === 'word' && words.includes(t.value.toUpperCase());

/** Tokens split at a sign that is not inside parentheses. */
function split(tokens, sign) {
    const parts = [[]];
    let depth = 0;
    for (const t of tokens) {
        if (isPunct(t, '(')) depth++;
        else if (isPunct(t, ')')) depth--;
        if (depth === 0 && isPunct(t, sign)) parts.push([]);
        else parts.at(-1).push(t);
    }
    return parts.filter(p => p.length);
}

/** Does a statement only read? */
function onlyReads(sql, dialect) {
    const tokens = tokensOf(sql, dialect);
    const [first] = tokens;
    if (isWord(first, 'SELECT')) return !isWord(tokens[1], 'SETVAL', 'NEXTVAL');
    if (isWord(first, 'WITH')) return !tokens.some((t, i) => isWord(t, 'INSERT', 'DELETE') || (isWord(t, 'UPDATE') && !isWord(tokens[i - 1], 'FOR')));
    if (isWord(first, 'PRAGMA')) return !tokens.some(t => isPunct(t, '='));
    return isWord(first, 'SHOW', 'EXPLAIN', 'DESCRIBE', 'DESC', 'VALUES', 'TABLE');
}

const two = (n, width = 2) => String(n).padStart(width, '0');

/** A value as SQL text; undefined for one that has no safe text. */
function literal(value, dialect) {
    if (value === null || value === undefined) return 'NULL';
    if (typeof value === 'boolean') return dialect === 'postgres' ? String(value).toUpperCase() : value ? '1' : '0';
    if (typeof value === 'number' && !Number.isFinite(value)) return undefined;
    if (typeof value === 'number' || typeof value === 'bigint') return value < 0 ? `(${value})` : String(value);
    if (typeof value === 'string') return `'${(dialect === 'mysql' ? value.replace(/\\/g, '\\\\') : value).replace(/'/g, "''")}'`;
    if (ArrayBuffer.isView(value)) {
        const hex = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex');
        return dialect === 'postgres' ? `'\\x${hex}'::bytea` : `X'${hex}'`;
    }
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        if (dialect !== 'mysql') return `'${value.toISOString()}'`;
        // As the driver sends it: the local time.
        return `'${two(value.getFullYear(), 4)}-${two(value.getMonth() + 1)}-${two(value.getDate())} ${two(value.getHours())}:${two(value.getMinutes())}:${two(value.getSeconds())}.${two(value.getMilliseconds(), 3)}'`;
    }
    return undefined;
}

/**
 * A statement as a script has it: on one line where that changes nothing, with
 * its values in place, and with a `;`. A value that has no safe text leaves the
 * placeholders, and the values in a comment.
 */
export function statementText(sql, params, dialect) {
    const text = String(sql);
    const values = (Array.isArray(params) ? params : []).map(v => literal(v, dialect));
    const inPlace = !values.includes(undefined);
    const tokens = tokensOf(text, dialect);
    while (isPunct(tokens.at(-1), ';')) tokens.pop();
    let out = '';
    let at = 0;
    let given = 0;
    for (const t of tokens) {
        if (out && t.start > at) out += ' ';
        at = t.end;
        let value;
        if (inPlace && values.length) {
            if (dialect === 'postgres' && t.kind === 'word' && /^\$\d+$/.test(t.value)) value = values[Number(t.value.slice(1)) - 1];
            else if (dialect !== 'postgres' && isPunct(t, '?')) value = values[given++];
        }
        out += value === undefined ? text.slice(t.start, t.end) : value;
    }
    if (!out) out = text.trim().replace(/;$/, '');
    return inPlace ? `${out};` : `${out}; -- params: ${tools.preview(params)}`;
}

/** Statements as a DO block of PostgreSQL has them: it takes no SELECT whose rows go nowhere, but PERFORM is the same. */
export function inBlock(sql) {
    const tokens = tokensOf(sql, 'postgres');
    if (tokens.some(t => t.kind === 'word' && /^atomic$/i.test(t.value))) return sql;      // the body of a function
    const selects = tokens.filter((t, i) => (i === 0 || isPunct(tokens[i - 1], ';')) && t.kind === 'word' && /^select$/i.test(t.value));
    return selects.reduceRight((text, { start, end }) => `${text.slice(0, start)}PERFORM${text.slice(end)}`, sql);
}

/** Reads a statement word by word. */
class Reader {
    constructor(sql, tokens, dialect) { this.sql = sql; this.tokens = tokens; this.dialect = dialect; this.at = 0; }
    get next() { return this.tokens[this.at]; }
    /** Go past these words when they come next. */
    take(...words) {
        if (!words.every((w, i) => isWord(this.tokens[this.at + i], w))) return false;
        this.at += words.length;
        return true;
    }
    /** Go past any of these words. */
    skip(...words) { while (isWord(this.next, ...words)) this.at++; }
    /** A name without its schema; PostgreSQL has one without quotes in lower case. */
    name() {
        let t = this.tokens[this.at++];
        while (isPunct(this.next, '.')) { this.at++; t = this.tokens[this.at++]; }
        if (!t || t.kind === 'punct') return null;
        return this.dialect === 'postgres' && !t.quoted ? t.value.toLowerCase() : t.value;
    }
    /** What stands between the next parentheses. */
    group() {
        if (!isPunct(this.next, '(')) return null;
        let depth = 0;
        const from = this.at + 1;
        for (; this.at < this.tokens.length; this.at++) {
            if (isPunct(this.next, '(')) depth++;
            else if (isPunct(this.next, ')') && --depth === 0) return this.tokens.slice(from, this.at++);
        }
        return null;
    }
    rest() { return this.tokens.slice(this.at); }
    on(tokens) { return new Reader(this.sql, tokens, this.dialect); }
    text(tokens) { return tokens.length ? this.sql.slice(tokens[0].start, tokens.at(-1).end) : ''; }
}

const AFTER_TYPE = ['NOT', 'NULL', 'DEFAULT', 'PRIMARY', 'UNIQUE', 'CHECK', 'REFERENCES', 'COLLATE', 'GENERATED', 'AS', 'AUTO_INCREMENT', 'AUTOINCREMENT', 'CONSTRAINT', 'COMMENT', 'CHARACTER', 'ON', 'FIRST', 'AFTER', 'USING'];
const NO_COLUMN = ['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN', 'KEY', 'INDEX', 'FULLTEXT', 'SPATIAL', 'EXCLUDE', 'LIKE', 'PARTITION'];

/** The text of the value after DEFAULT, or null. */
function defaultText(r) {
    const from = r.at;
    if (isPunct(r.next, '(')) return r.text(r.group() || []);
    if (isPunct(r.next, '-') || isPunct(r.next, '+')) r.at++;
    r.at++;
    if (isPunct(r.next, '(')) r.group();
    while (isPunct(r.next, ':')) { r.at++; if (r.next && r.next.kind !== 'punct') r.at++; }
    const text = r.text(r.tokens.slice(from, r.at));
    return /^NULL$/i.test(text) ? null : text;
}

/** One column definition as getTableInfo() of every engine would list it. */
function columnFrom(r, table) {
    const name = r.name();
    const body = r.rest();
    let end = body.findIndex(t => isWord(t, ...AFTER_TYPE));
    if (end < 0) end = body.length;
    const type = r.text(body.slice(0, end));
    const key = body.some((t, i) => isWord(t, 'PRIMARY') && isWord(body[i + 1], 'KEY'));
    const required = notNullRanges(body).length > 0;
    const at = body.findIndex(t => isWord(t, 'DEFAULT'));
    const reader = r.on(body);
    reader.at = at + 1;
    const computed = body.some((t, i) => isWord(t, 'AS') && isPunct(body[i + 1], '('));
    return {
        name, type, data_type: type.toLowerCase(),
        notnull: required ? 1 : 0, is_nullable: required || key ? 'NO' : 'YES',
        dflt_value: at >= 0 ? defaultText(reader) : /^(BIG|SMALL)?SERIAL$/i.test(type) ? `nextval('"${table}_${name}_seq"'::regclass)` : null, pk: key ? 1 : 0,
        hidden: !computed ? 0 : body.some(t => isWord(t, 'STORED')) ? 3 : 2,     // as PRAGMA table_xinfo says it
        definition: r.text(body),
    };
}

const setNullable = (column, nullable) => {
    column.notnull = nullable ? 0 : 1;
    column.is_nullable = nullable ? 'YES' : 'NO';
};

/** What a table has, by name and in small letters. */
const shapeOf = ({ name, columns, indexes }) => ({ name, columns: new Set(columns.map(c => c.name.toLowerCase())), indexes: new Set(indexes.filter(i => i.origin !== 'constraint' && !/^sqlite_autoindex_/i.test(i.name)).map(i => i.name.toLowerCase())) });

/**
 * The tables as they are after the statements given to follow().
 *
 * @param {object} context - A context of the database the script is for
 * @param {{ empty?: boolean }} [options] - empty: the script is for a database without tables, whatever this one has
 */
export class PlannedSchema {
    constructor(context, { empty = false } = {}) {
        this.dialect = context.isSQLite ? 'sqlite' : context.isMySQL ? 'mysql' : 'postgres';
        this.empty = empty;
        this._engine = context._SQLEngine;
        // Its questions go to the database itself, also while planOn() has the planned engine in the context: that one
        // waits until every statement is read, and reading a statement can be what asks.
        this._facade = Object.create(context.database, { context: { value: Object.create(context, { _SQLEngine: { value: this._engine } }) } });
        this._tables = new Map();              // key of a name -> the table; null once it is dropped
        this._followed = Promise.resolve();    // statements are read one after the other
        this._texts = [];                      // SQLite: those that change what there is, as they were given
        this._functions = new Map();           // PostgreSQL: the name of a function that the script makes -> its statement
        this._before = null;                   // since(): the tables as they were then
    }

    _key(name) { return this.dialect === 'postgres' ? String(name) : String(name).toLowerCase(); }

    /** The table as it is by now, or null. */
    async _table(name) {
        const key = this._key(name);
        if (this._tables.has(key)) return this._tables.get(key);
        if (this.empty || !(await this._engine.tableExists(String(name)))) return null;
        const query = (sql, params) => this._engine.query(sql, params);
        const objects = this.dialect === 'postgres' ? await postgresObjects(query, String(name)) : { constraints: [], indexes: [] };
        const table = {
            name: String(name), made: false, changed: false,
            // `from`: where the database has the column, whatever the script calls it by now.
            columns: (await this._engine.getTableInfo(String(name))).map(c => ({ ...c, from: { table: String(name), column: c.name } })),
            indexes: (await this._facade.listIndexes(String(name))).map(index => {
                const own = objects.indexes.find(i => i.name === index.name);
                return own ? { ...index, tail: this._indexTail(own.sql), uses: own.columns.map(c => c.toLowerCase()) } : index;
            }),
            foreignKeys: this.dialect === 'mysql' ? await this._engine.getForeignKeys(String(name))
                : this.dialect === 'sqlite' ? sqliteForeignKeys(this._engine.db, String(name)) : [],
            // MySQL: the rules. PostgreSQL: whatever stands on the columns, except the primary key.
            constraints: objects.constraints.map(c => ({ ...c, columns: c.columns.map(column => column.toLowerCase()) })),
        };
        if (this.dialect === 'mysql') for (const rule of await mysqlChecks(query, String(name))) this._addCheck(table, rule.name, rule.sql);
        // The index that MySQL makes for a foreign key has its name.
        if (this.dialect === 'mysql') for (const index of table.indexes) if (!index.unique && index.columns.length === 1 && table.foreignKeys.some(key => this._key(key.name) === this._key(index.name))) index.ofKey = true;
        this._tables.set(key, table);
        this._before?.set(key, shapeOf(table));
        return table;
    }

    /**
     * SQLite: from here on, remember what the tables were like. Returns a function that says what has to be so
     * after the statements given since: conditions in SQL. A column that is added is there, and so is an index;
     * one that is dropped is not. What else the database has says nothing.
     */
    since() {
        this._before = new Map([...this._tables].filter(([, table]) => table).map(([key, table]) => [key, shapeOf(table)]));
        const from = this._texts.length;
        return async () => {
            await this._followed;
            const text = (word) => `'${String(word).replace(/'/g, "''")}'`;
            const object = (type, name, there) => `${there ? '' : 'NOT '}EXISTS (SELECT 1 FROM sqlite_schema WHERE type = '${type}' AND lower(name) = ${text(String(name).toLowerCase())})`;
            const conditions = [];
            const triggers = new Map();
            for (const [key, table] of this._tables) {
                const was = this._before.get(key), is = table && shapeOf(table);
                if (!was && !is) continue;                             // it came and went
                if (!was || !is) conditions.push(object('table', (is || was).name, !!is));
                if (!is) continue;
                for (const [list, from] of [['columns', `pragma_table_xinfo(${text(is.name)}) WHERE`], ['indexes', "sqlite_schema WHERE type = 'index' AND"]]) {
                    const count = (names, there) => { if (names.length) conditions.push(`(SELECT COUNT(*) FROM ${from} lower(name) IN (${names.map(text).join(', ')})) = ${there ? names.length : 0}`); };
                    count([...is[list]].filter(name => !was?.[list].has(name)), true);
                    count([...was?.[list] || []].filter(name => !is[list].has(name)), false);
                }
            }
            for (const sql of this._texts.slice(from)) {
                const r = new Reader(sql, tokensOf(sql, 'sqlite'), 'sqlite');
                const there = r.take('CREATE');
                if (!there && !r.take('DROP')) continue;
                r.skip('TEMP', 'TEMPORARY');
                if (!r.take('TRIGGER')) continue;
                r.take('IF', 'NOT', 'EXISTS');
                r.take('IF', 'EXISTS');
                triggers.set(r.name(), there);
            }
            for (const [name, there] of triggers) conditions.push(object('trigger', name, there));
            this._before = null;
            return conditions;
        };
    }

    /** PostgreSQL: the text search configuration in a trigger function that the script makes; undefined when it makes none. */
    async searchConfig(functionName) {
        await this._followed;
        return /to_tsvector\('([^']+)'/.exec(this._functions.get(functionName) || '')?.[1];
    }

    async _changed(name) {
        const table = name && await this._table(name);
        if (table) table.changed = true;
        return table;
    }

    /** Read a statement: what it makes, changes or drops is so from here on. */
    follow(sql) {
        const text = String(sql);
        const tokens = tokensOf(text, this.dialect);
        if (this.dialect === 'sqlite' && (isWord(tokens[0], 'CREATE', 'ALTER', 'DROP') || (isWord(tokens[0], 'PRAGMA') && isWord(tokens[1], 'LEGACY_ALTER_TABLE')))) this._texts.push(text);
        this._followed = this._followed.then(async () => {
            for (const statement of split(tokens, ';')) await this._statement(new Reader(text, statement, this.dialect));
        });
        this._followed.catch(() => {});        // told to whoever asks next, and to settled()
        return this._followed;
    }

    /** Every statement given so far is read; throws when the database could not be asked about one. */
    async settled() {
        await this._followed;
    }

    async _statement(r) {
        if (r.take('CREATE')) {
            r.skip('OR', 'REPLACE', 'TEMP', 'TEMPORARY', 'UNLOGGED', 'VIRTUAL');
            if (r.take('TABLE')) return this._createTable(r);
            const unique = r.take('UNIQUE');
            r.skip('FULLTEXT', 'SPATIAL');
            if (r.take('INDEX')) return this._createIndex(r, unique);
            if (r.take('FUNCTION')) this._functions.set(r.name(), r.sql);
        } else if (r.take('DROP')) {
            if (r.take('TABLE')) {
                r.take('IF', 'EXISTS');
                for (const part of split(r.rest(), ',')) {
                    const name = r.on(part).name();
                    if (name) this._tables.set(this._key(name), null);
                }
            } else if (r.take('INDEX')) {
                r.take('CONCURRENTLY');
                r.take('IF', 'EXISTS');
                const index = r.name();
                return this._dropIndex(index, r.take('ON') ? r.name() : null);
            }
        } else if (r.take('ALTER', 'TABLE')) {
            r.take('IF', 'EXISTS');
            r.take('ONLY');
            const table = await this._changed(r.name());
            if (table) for (const action of split(r.rest(), ',')) this._alter(table, r.on(action));
        } else if (r.take('RENAME', 'TABLE')) {
            for (const part of split(r.rest(), ',')) {
                const one = r.on(part);
                const table = await this._changed(one.name());
                if (table && one.take('TO')) this._rename(table, one.name());
            }
        }
    }

    async _createTable(r) {
        r.take('IF', 'NOT', 'EXISTS');
        const name = r.name();
        if (!name || await this._table(name)) return;
        const table = { name, made: true, changed: true, columns: [], indexes: [], foreignKeys: [], constraints: [] };
        this._tables.set(this._key(name), table);
        if (r.take('USING')) return;                              // a virtual table
        if (r.take('LIKE')) {
            const from = await this._table(r.name());
            if (from) table.columns = from.columns.map(c => ({ ...c }));
            return;
        }
        if (this.dialect === 'sqlite') table.foreignKeys = foreignKeysOf(r.sql);
        const definitions = split(r.group() || [], ',');
        for (const definition of definitions) {
            if (!isWord(definition[0], ...NO_COLUMN)) { table.columns.push(columnFrom(r.on(definition), table.name)); continue; }
            const at = definition.findIndex((t, i) => isWord(t, 'PRIMARY') && isWord(definition[i + 1], 'KEY'));
            if (at < 0) continue;
            const key = r.on(definition.slice(at + 2));
            for (const part of split(key.group() || [], ',')) {
                const column = this._column(table, r.on(part).name());
                if (column) Object.assign(column, { pk: 1, is_nullable: 'NO' });
            }
        }
        for (const definition of definitions) this._addClauses(table, r.sql, definition);
    }

    /** What a definition makes beside a column: its rules, and the index of a UNIQUE. SQLite is asked for its text. */
    _addClauses(table, sql, definition) {
        if (this.dialect === 'sqlite') return;
        for (const rule of checksOf(sql, definition)) this._addCheck(table, rule.name, rule.sql);
        const column = this._column(table, definition[0].value)?.name;
        if (column && clausesOf(definition).some(clause => clause.kind === 'UNIQUE')) this._addUnique(table, column);
    }

    /** The index of a UNIQUE on one column, with the name that the database gives it. */
    _addUnique(table, column) {
        const postgres = this.dialect === 'postgres';
        let name = postgres ? nameOfCheck('postgres', table.name, [column], [...table.constraints, ...table.indexes].map(one => one.name), 'key') : column;
        if (postgres) table.constraints.push({ name, type: 'u', sql: `UNIQUE ("${column}")`, columns: [column.toLowerCase()] });
        for (let n = 2; !postgres && table.indexes.some(i => this._key(i.name) === this._key(name)); n++) name = `${column}_${n}`;
        this._keyIndexGoes(table, column);
        table.indexes.push({
            name, table: table.name, unique: true, columns: [column], keys: [{ column, order: 'asc', collation: null, prefixLength: null }],
            partial: false, predicate: null, valid: true, ready: true, origin: postgres ? 'constraint' : 'index',
        });
    }

    _addCheck(table, name, sql) {
        if (this.dialect === 'sqlite') return;
        const names = table.columns.map(c => c.name);
        const columns = columnsOf(sql, names, this.dialect);
        const made = name || nameOfCheck(this.dialect, table.name, names.filter(c => columns.includes(c.toLowerCase())), table.constraints.map(c => c.name));
        table.constraints.push({ name: made, type: 'c', sql: `CHECK (${sql})`, columns });
    }

    /** What stands in a CREATE INDEX after the name of the table. */
    _indexTail(sql) {
        const r = new Reader(sql, tokensOf(sql, this.dialect), this.dialect);
        while (r.next && !r.take('ON')) r.at++;
        r.take('ONLY');
        r.name();
        return r.text(r.rest());
    }

    _column(table, name) {
        return name && table.columns.find(c => this._key(c.name) === this._key(name));
    }

    async _createIndex(r, unique) {
        r.take('CONCURRENTLY');
        r.take('IF', 'NOT', 'EXISTS');
        const name = r.name();
        if (!r.take('ON')) return;
        r.take('ONLY');
        const table = await this._changed(r.name());
        const tail = r.text(r.rest());
        if (table && r.take('USING')) r.name();
        if (table) this._addIndex(table, name, unique, r, tail);
    }

    _addIndex(table, name, unique, r, tail = '') {
        if (table.indexes.some(i => i.name === name)) return;
        const keys = split(r.group() || [], ',').map(part => {
            const expression = expressionIn(r.sql, part, this.dialect);
            const column = expression ? null : r.on(part).name();
            return { column, order: part.some(t => isWord(t, 'DESC')) ? 'desc' : 'asc', collation: null, prefixLength: null, ...(expression ? { expression } : {}) };
        });
        const where = r.take('WHERE') ? r.text(r.rest()) : null;
        if (keys[0]?.column) this._keyIndexGoes(table, keys[0].column);
        table.indexes.push({
            name, table: table.name, unique, columns: keys.map(k => k.column).filter(column => column !== null), keys,
            partial: where !== null, predicate: where, valid: true, ready: true, origin: 'index',
            ...(this.dialect === 'postgres' ? { tail, uses: columnsOf(tail, table.columns.map(c => c.name), this.dialect) } : {}),
        });
    }

    _keyIndex(table, name, column) {
        return { name, table: table.name, unique: false, columns: [column], keys: [{ column, order: 'asc', collation: null, prefixLength: null }], partial: false, predicate: null, valid: true, ready: true, origin: 'index', ofKey: true };
    }

    /** MySQL lets go of the one that it made for a foreign key, when another one serves the key. */
    _keyIndexGoes(table, column) {
        table.indexes = table.indexes.filter(i => !i.ofKey || this._key(i.columns[0]) !== this._key(column));
    }

    async _dropIndex(name, tableName) {
        if (tableName) await this._changed(tableName);
        else if (!this.empty) {
            const live = (await this._facade.listIndexes()).find(i => i.name === name);
            if (live) await this._changed(live.table);
        }
        for (const table of this._tables.values()) {
            if (table && (!tableName || this._key(table.name) === this._key(tableName))) table.indexes = table.indexes.filter(i => i.name !== name);
        }
    }

    _rename(table, name) {
        if (!name) return;
        this._tables.set(this._key(table.name), null);
        table.name = name;
        table.made = true;                       // the database has no table of this name
        for (const index of table.indexes) index.table = name;
        // MySQL gives its own names of rules the new name of the table, where the server tells big from small letters.
        if (this.dialect === 'mysql') for (const rule of table.constraints) if (rule.name && isAuto(rule.name, 'mysql')) Object.assign(rule, { name: null, number: Number(/\d+$/.exec(rule.name)[0]) });
        this._tables.set(this._key(name), table);
    }

    _alter(table, r) {
        if (r.take('RENAME')) {
            if (r.take('TO')) return this._rename(table, r.name());
            if (isWord(r.next, 'CONSTRAINT', 'INDEX', 'KEY')) return;
            r.take('COLUMN');
            const from = r.name();
            const column = this._column(table, from);
            if (r.take('TO')) this._renameColumn(table, column, r.name());
        } else if (r.take('ADD')) {
            if (r.take('CONSTRAINT')) {
                const name = r.name();
                const sql = r.text(r.rest());
                if (r.take('CHECK')) this._addCheck(table, name, r.text(r.group() || []));
                else if (r.take('FOREIGN', 'KEY')) {
                    const column = r.on(r.group() || []).name();
                    table.foreignKeys.push({ name, column, ...targetIn(sql, this.dialect) });
                    // MySQL makes an index for it when there is none that serves it.
                    if (this.dialect === 'mysql' && column && !table.indexes.some(i => this._key(i.columns[0]) === this._key(column))) table.indexes.push(this._keyIndex(table, name, column));
                    if (this.dialect === 'postgres' && column) table.constraints.push({ name, type: 'f', sql, columns: [column.toLowerCase()] });
                }
                return;
            }
            if (r.take('CHECK')) return this._addCheck(table, null, r.text(r.group() || []));
            const unique = r.take('UNIQUE');
            r.skip('FULLTEXT', 'SPATIAL');
            if (r.take('INDEX') || r.take('KEY')) { const name = r.name(); return this._addIndex(table, name, unique, r); }
            if (unique) {
                const columns = split(r.group() || [], ',').map(part => this._column(table, r.on(part).name())?.name);
                if (this.dialect === 'postgres' && columns.length === 1 && columns[0]) this._addUnique(table, columns[0]);
                return;
            }
            if (!r.take('COLUMN') && isWord(r.next, ...NO_COLUMN)) return;
            r.take('IF', 'NOT', 'EXISTS');
            const definition = r.rest();
            const column = columnFrom(r, table.name);
            if (column.name && !this._column(table, column.name)) { table.columns.push(column); this._addClauses(table, r.sql, definition); }
        } else if (r.take('DROP')) {
            if (r.take('FOREIGN', 'KEY') || r.take('CONSTRAINT') || (this.dialect === 'mysql' && r.take('CHECK'))) {
                r.take('IF', 'EXISTS');
                const name = r.name();
                table.foreignKeys = table.foreignKeys.filter(k => k.name !== name);
                table.constraints = table.constraints.filter(c => c.name === null || this._key(c.name) !== this._key(name));
                table.indexes = table.indexes.filter(i => i.origin !== 'constraint' || i.name !== name);
                return;
            }
            if (r.take('INDEX') || r.take('KEY')) { const name = r.name(); table.indexes = table.indexes.filter(i => i.name !== name); return; }
            if (!r.take('COLUMN') && isWord(r.next, ...NO_COLUMN)) return;
            r.take('IF', 'EXISTS');
            const column = this._column(table, r.name());
            if (!column) return;
            table.columns = table.columns.filter(c => c !== column);
            const uses = (columns) => !!columns && columns.includes(column.name.toLowerCase());
            // MySQL keeps an index over the columns that stay.
            if (this.dialect === 'mysql') for (const index of table.indexes) {
                index.columns = index.columns.filter(c => c !== column.name);
                index.keys = index.keys.filter(k => k.column !== column.name);
            }
            table.indexes = table.indexes.filter(i => i.keys.length > 0 && !i.columns.includes(column.name) && !uses(i.uses));
            table.constraints = table.constraints.filter(c => !uses(c.columns));
        } else if (r.take('MODIFY') || isWord(r.next, 'CHANGE')) {
            const renamed = r.take('CHANGE');
            r.take('COLUMN');
            const old = this._column(table, renamed ? r.name() : r.next?.value);
            const definition = r.rest();
            const column = columnFrom(r);
            if (!old) return;
            if (renamed) this._renameColumn(table, old, column.name);
            Object.assign(old, column, { pk: old.pk || column.pk });
            this._addClauses(table, r.sql, definition);
        } else if (r.take('ALTER')) {
            r.take('COLUMN');
            const column = this._column(table, r.name());
            if (!column) return;
            if (r.take('SET', 'NOT', 'NULL')) setNullable(column, false);
            else if (r.take('DROP', 'NOT', 'NULL')) setNullable(column, true);
            else if (r.take('SET', 'DEFAULT')) column.dflt_value = defaultText(r);
            else if (r.take('DROP', 'DEFAULT')) column.dflt_value = null;
            else if (r.take('DROP', 'EXPRESSION')) column.hidden = 0;
            else if (r.take('TYPE') || r.take('SET', 'DATA', 'TYPE')) {
                const end = r.rest().findIndex(t => isWord(t, 'USING', 'COLLATE'));
                column.type = r.text(end < 0 ? r.rest() : r.rest().slice(0, end));
                column.data_type = column.type.toLowerCase();
            }
        }
    }

    _renameColumn(table, column, name) {
        if (!column || !name) return;
        const called = new Map([[column.name.toLowerCase(), name]]);
        const text = (sql) => withNames(sql, called, this.dialect);
        for (const index of table.indexes) {
            index.columns = index.columns.map(c => (c === column.name ? name : c));
            index.keys = index.keys.map(k => (k.column === column.name ? { ...k, column: name } : k.expression ? { ...k, expression: text(k.expression) } : k));
            index.predicate = text(index.predicate);
        }
        const now = (columns) => columns.map(c => (called.has(c) ? name.toLowerCase() : c));
        for (const index of table.indexes) if (index.uses) Object.assign(index, { uses: now(index.uses), tail: text(index.tail) });
        for (const rule of table.constraints) Object.assign(rule, { columns: now(rule.columns), ...(rule.type === 'c' ? { sql: text(rule.sql) } : {}) });
        for (const key of table.foreignKeys) {
            if (key.columns) key.columns = key.columns.map(c => (c === column.name ? name : c));
            else if (key.column === column.name) key.column = name;
        }
        column.name = name;
    }

    // ---- What a migration asks ------------------------------------------

    async tableExists(name) {
        await this._followed;
        const table = await this._table(name);
        // SQLite is asked for the exact name, as its engine asks.
        return !!table && (this.dialect !== 'sqlite' || table.name === String(name));
    }

    async getTableInfo(name) {
        await this._followed;
        const table = await this._table(name);
        return table ? table.columns.map(({ definition: _definition, from: _from, ...column }) => column) : [];
    }

    /** MySQL: { name, column, refTable, onDelete }. SQLite: those that stand on their own in the table, { name, columns }. PostgreSQL: see postgresObjects(). */
    async getForeignKeys(name) {
        await this._followed;
        return ((await this._table(name))?.foreignKeys || []).map(key => ({ ...key }));
    }

    /** MySQL: what stands after the name of a column in the text of its table. */
    async mysqlDefinition(tableName, name) {
        await this._followed;
        const table = await this._table(tableName);
        const column = table && this._column(table, name);
        const definition = column && await this._mysqlDefinition(column);
        if (!definition) throw new Error(`masterrecord: MySQL has no column '${name}' in the text of the table '${tableName}'.`);
        return definition;
    }

    async _mysqlDefinition(column) {
        if (column.definition !== undefined) return column.definition;
        const rows = await this._engine.query(`SHOW CREATE TABLE \`${column.from.table}\``, []);
        return mysqlColumnLine(String(rows[0] && (rows[0]['Create Table'] || Object.values(rows[0])[1])), column.from.column)?.definition;
    }

    /** MySQL: a rule goes whose name only the server knows. */
    async dropCheck(name, number) {
        await this._followed;
        const table = await this._changed(name);
        table.constraints = table.constraints.filter(c => c.type !== 'c' || c.name !== null || c.number !== number);
    }

    /** MySQL and PostgreSQL: the rules of a table, { name, auto, sql }. MySQL: name is null when only the server knows it, and `number` is the one at its end. */
    async listChecks(name) {
        await this._followed;
        return ((await this._table(name))?.constraints || []).filter(c => c.type === 'c').map(c => ({ name: c.name, auto: isAuto(c.name, this.dialect), sql: c.sql, ...(c.number ? { number: c.number } : {}) }));
    }

    /** PostgreSQL: what stands on the columns of a table, as postgresObjects() has it; columns in small letters. */
    async postgresObjects(name) {
        await this._followed;
        const { constraints = [], indexes = [] } = (await this._table(name)) || {};
        return {
            constraints: constraints.map(c => ({ ...c })),
            indexes: indexes.filter(i => i.uses).map(i => ({ name: i.name, sql: `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX "${i.name}" ON "${i.table}" ${i.tail}`, columns: [...i.uses] })),
        };
    }

    /**
     * SQLite: the text of a table, its indexes and its triggers, as sqliteTable() has them. SQLite
     * itself says what the statements so far make of them: they run on a database in memory that
     * has the tables of this one, without their rows.
     */
    async sqliteTable(name) {
        await this._followed;
        const live = this._engine.db;
        const db = new live.constructor(':memory:');
        const failed = [];
        const run = (sql) => { try { db.exec(sql); } catch (error) { failed.push({ sql, error }); } };
        try {
            db.pragma('foreign_keys = OFF');
            // A virtual table makes its own tables.
            if (!this.empty) for (const { sql } of live.prepare(`SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
                AND name NOT IN (SELECT name FROM pragma_table_list WHERE type = 'shadow')
                ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, rowid`).all()) run(sql);
            for (const sql of this._texts) run(sql);
            // One that only runs on the real database, such as an index with a function of the app: it matters when it is about this table.
            const about = failed.find(({ sql }) => tokensOf(sql, 'sqlite').some(t => t.kind !== 'string' && this._key(t.value) === this._key(name)));
            if (about) throw new Error(`the table '${name}' has to be made again, and this statement about it could not be followed: ${statementText(about.sql, [], 'sqlite')} (${about.error.message}). Run the migration with update-database.`);
            return sqliteTable(db, name);
        } finally { db.close(); }
    }

    async listTables() {
        await this._followed;
        const live = this.empty ? [] : (await this._facade.listTables()).filter(name => !this._tables.has(this._key(name)));
        return [...live, ...[...this._tables.values()].filter(Boolean).map(t => t.name)].sort();
    }

    async getColumns(name) {
        await this._followed;
        const table = await this._table(name);
        if (table && !table.changed) return this._facade.getColumns(name);
        return (table ? table.columns : []).map(c => {
            const type = String(c.type || c.data_type || '').toLowerCase();
            const length = /char(?:acter)?(?:\s+varying)?\s*\(\s*(\d+)\s*\)/.exec(type);
            const value = c.dflt_value === null || c.dflt_value === undefined ? null : String(c.dflt_value);
            const quoted = value === null ? null : /^'((?:[^']|'')*)'/.exec(value);
            return {
                name: c.name, type: type.replace(/\s*\(.*$/, ''), nullable: c.is_nullable ? c.is_nullable === 'YES' : !c.notnull,
                primaryKey: Number(c.pk) > 0, default: quoted ? quoted[1].replace(/''/g, "'") : value, rawDefault: value,
                maxLength: length ? Number(length[1]) : null,
            };
        });
    }

    async listIndexes(name = null) {
        await this._followed;
        const copy = (table) => (table ? table.indexes.map(({ tail: _tail, uses: _uses, ...index }) => index) : []);
        if (name) return copy(await this._table(name));
        const live = this.empty ? [] : (await this._facade.listIndexes()).filter(i => !this._tables.has(this._key(i.table)));
        return [...live, ...[...this._tables.values()].flatMap(copy)].sort((a, b) => (a.table + a.name).localeCompare(b.table + b.name));
    }

    /** Is this a table that only the script has? It has no rows yet. */
    async isNew(name) {
        await this._followed;
        return this.empty || !!this._tables.get(this._key(name))?.made;
    }

    /** Does a statement read a table that only the script has? */
    async readsNew(sql) {
        await this._followed;
        const made = new Set([...this._tables].filter(([, table]) => table?.made).map(([key]) => key));
        return made.size > 0 && tokensOf(sql, this.dialect).some(t => (t.kind === 'word' || t.kind === 'ident') && made.has(this._key(t.value)));
    }

    /** schema.dropNotNull() for a script: the statements, given to `execute`. */
    async dropNotNull(tableName, names, execute) {
        await this._followed;
        const table = await this._table(tableName);
        const result = { tableName, changed: [], skipped: [], method: this.dialect === 'mysql' ? 'modify' : 'alter' };
        const todo = [];
        for (const name of names) {
            const column = table && this._column(table, name);
            if (!column) result.skipped.push({ name, reason: table ? 'column does not exist' : 'table does not exist' });
            else if (Number(column.pk) > 0) throw new Error(`masterrecord: dropNotNull — '${tableName}.${name}' is part of the primary key; a key column cannot be made optional.`);
            else if (column.is_nullable ? column.is_nullable === 'YES' : !column.notnull) result.skipped.push({ name, reason: 'already nullable' });
            else todo.push(column);
        }
        if (!todo.length) return result;
        if (this.dialect === 'mysql') {
            const parts = [];
            for (const column of todo) {
                const definition = await this._mysqlDefinition(column);
                const relaxed = definition && mysqlDefinitionWithNull(definition);
                if (!relaxed) throw new Error(`masterrecord: dropNotNull — the MySQL definition of '${tableName}.${column.name}' was not recognised.`);
                parts.push(`MODIFY COLUMN \`${column.name}\` ${relaxed}`);
            }
            await execute(`ALTER TABLE \`${tableName}\` ${parts.join(', ')}`);
        } else if (this.dialect === 'postgres') {
            await execute(`ALTER TABLE "${tableName}" ${todo.map(c => `ALTER COLUMN "${c.name}" DROP NOT NULL`).join(', ')}`);
        } else {
            for (const column of todo) await execute(`ALTER TABLE "${tableName}" ALTER COLUMN "${column.name}" DROP NOT NULL`);
        }
        result.changed.push(...todo.map(c => c.name));
        return result;
    }
}

const NOTHING = { get: null, all: [], getCount: { count: 0 }, getAggregate: null, getByteSlice: null };

/**
 * An engine for a migration that is written down and not run. Every statement
 * that changes something goes to `write(sql, params)`; the questions a migration
 * asks about tables are answered by the plan, and rows are read from the
 * database. A table that only the script has gives no rows.
 */
function plannedEngine(plan, engine, write) {
    const planned = Object.create(engine);
    const nothingChanged = () => (plan.dialect === 'sqlite' ? { changes: 0, lastInsertRowid: 0 }
        : plan.dialect === 'mysql' ? { affectedRows: 0, changedRows: 0, insertId: 0 } : { rowCount: 0, rows: [] });
    // "Nothing changed" ends a loop that goes on until no row is left.
    const put = (sql, params) => { write(sql, params); plan.follow(sql); return nothingChanged(); };

    planned.planned = plan;
    planned.tableExists = (name) => plan.tableExists(name);
    planned.getTableInfo = (name) => plan.getTableInfo(name);
    planned.getForeignKeys = (name) => plan.getForeignKeys(name);
    planned._execute = put;
    planned._executeUnprepared = async (sql) => put(sql);
    planned.query = async (sql, params) => {
        if (onlyReads(sql, plan.dialect)) return await plan.readsNew(sql) ? [] : engine.query(sql, params);
        const result = put(sql, params);
        return plan.dialect === 'postgres' || /\bRETURNING\b/i.test(sql) ? [] : result;
    };
    planned.exec = planned.query;

    // Rows written through the model.
    if (plan.dialect === 'sqlite') {
        planned._executeWithParams = planned._run = planned._runWithParams = put;
    } else {
        planned._runWithParams = async (sql, params, options) => (onlyReads(sql, plan.dialect) ? engine._runWithParams(sql, params, options) : put(sql, params));
    }
    planned.affectedRows = () => 1;
    planned._runReturning = (sql, params) => { put(sql, params); return []; };
    planned.selectRows = async (sql, ...more) => (await plan.readsNew(sql) ? [] : engine.selectRows(sql, ...more));
    // Nothing is changed yet, so no row was reached: 0, and no rows for { returning }, their last argument.
    planned.executeUpdate = async (query, entity, setters, returning) => { await engine.executeUpdate.call(planned, query, entity, setters, returning); return returning ? [] : 0; };
    planned.executeDelete = async (query, entity, returning) => { await engine.executeDelete.call(planned, query, entity, returning); return returning ? [] : 0; };
    const refuseUnknownKey = (row) => {
        const key = tools.getPrimaryKeyObject(row.__entity);
        const value = key ? tools.dataValue(row, key) : null;
        if (key && row.__entity[key].auto && (value === null || value === undefined)) {
            throw new Error(`a row of ${row.__entity.__name} is added through the model, and the database gives its ${key} when it is written. Use this.seed() or this.context.execute() for it.`);
        }
    };
    planned.insert = async (row) => { refuseUnknownKey(row); return engine.insert.call(planned, row); };
    planned.bulkInsert = async (rows) => { for (const row of rows || []) refuseUnknownKey(row); return engine.bulkInsert.call(planned, rows); };
    for (const [name, nothing] of Object.entries(NOTHING)) {
        planned[name] = async (query, entity, ...more) => (await plan.isNew(entity.__name) ? structuredClone(nothing) : engine[name](query, entity, ...more));
    }
    return planned;
}

/**
 * Let a context write down what it is asked to do. Returns the function that
 * gives it its own engine back.
 */
export function planOn(context, plan, write) {
    const engine = context._SQLEngine;
    const facade = context.database;
    const own = ['_SQLEngine', '__database'].map(key => [key, Object.getOwnPropertyDescriptor(context, key)]);
    context._SQLEngine = plannedEngine(plan, engine, write);
    context.__database = Object.create(facade);
    for (const name of ['listTables', 'getColumns', 'listIndexes']) context.__database[name] = (table) => plan[name](table);
    context.__database.context = context;
    return () => {
        for (const [key, before] of own) {
            if (before) Object.defineProperty(context, key, before);
            else delete context[key];
        }
    };
}

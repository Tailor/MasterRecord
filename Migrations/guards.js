/**
 * Row guards (1.42.0): declarative "refuse this write" rules on a table,
 * compiled to each engine's trigger. No SQL text is accepted from the caller:
 * names are checked identifiers, values are literals masterrecord quotes, and
 * the condition is a small tree of objects.
 *
 *   createGuard({ tableName, name, on: ['insert', 'update', 'delete'], refuseWhen, message })
 *   dropGuard({ tableName, name })
 *
 * refuseWhen is a condition over "the row": the new row of an insert or
 * update (NEW in SQL), the old row of a delete (OLD; 1.43.0). One guard may
 * name all three events; each event reads its own row.
 *   true                                         always refuse
 *   { column, equals: value }                    NEW.column = value
 *   { column, notEquals: value }                 NEW.column <> value
 *   { column, greaterThan | atLeast | lessThan | atMost: value }   > >= < <= (1.62.0)
 *   { column, in | notIn: [value, ...] }         NEW.column [NOT] IN (...) (1.62.0)
 *   { column, isNull: true|false }               NEW.column IS [NOT] NULL
 *   { exists: { tableName, match: { theirColumn: 'newColumn', ... } } }
 *                                                a row of tableName whose theirColumn = the row's newColumn (all pairs)
 *   { notExists: { tableName, match } }          no such row
 *   { all: [cond, ...] }                         every condition holds
 *   { any: [cond, ...] }                         at least one holds
 *   { not: cond }                                the condition does not hold
 * Comparisons follow SQL: a NULL column matches none of them, notEquals and
 * notIn neither (use isNull). value is a string, a finite number or a boolean.
 *
 * What is created, per engine (name is the guard's name):
 *   SQLite      one trigger per event: <name>_insert, <name>_update, <name>_delete
 *               BEFORE <event> ON table [WHEN cond] BEGIN SELECT RAISE(ABORT, message); END
 *   MySQL       one trigger per event: <name>_insert, <name>_update, <name>_delete
 *               BEFORE <event> ... FOR EACH ROW [IF cond THEN] SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = message
 *   PostgreSQL  a function <name>() and a trigger <name> on the table
 *               BEFORE INSERT OR UPDATE OR DELETE ... FOR EACH ROW: the condition
 *               over NEW (insert, update) or OLD (delete, chosen by TG_OP), then
 *               RAISE EXCEPTION USING MESSAGE = message
 *
 * The same condition language, without exists/notExists, is the `where` of a
 * partial index (schema.createIndex / createCompositeIndex, 1.43.0): see
 * normalizeIndexPredicate and predicateSql.
 * The refused statement fails with an error whose message is the guard's
 * message on every engine (SQLite SQLITE_CONSTRAINT_TRIGGER, MySQL 1644 /
 * SQLSTATE 45000, PostgreSQL P0001).
 *
 * createGuard replaces a guard of the same name (its old triggers are dropped
 * first, so a changed `on` list leaves nothing behind); dropGuard drops what
 * either created and is a no-op when nothing is there.
 */

const EVENTS = ['insert', 'update', 'delete'];
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,59}$/;
const MESSAGE_MAX = 128;   // MySQL's MESSAGE_TEXT limit, applied on every engine

function ident(value, what) {
    if (typeof value !== 'string' || !IDENT.test(value)) {
        throw new Error(`masterrecord: guard ${what} must be an identifier (letters, digits, underscore; at most 60), got ${JSON.stringify(value)}.`);
    }
    return value;
}

/** Check and normalize a createGuard/dropGuard spec. */
export function normalizeGuardSpec(spec, op) {
    if (!spec || typeof spec !== 'object') throw new Error(`masterrecord: ${op} requires { tableName, name, ... }.`);
    const tableName = ident(spec.tableName, 'tableName');
    const name = ident(spec.name, 'name');
    if (op === 'dropGuard') return { tableName, name };

    const on = spec.on === undefined ? EVENTS : (Array.isArray(spec.on) ? spec.on : [spec.on]);
    if (!on.length) throw new Error('masterrecord: createGuard on must name at least one of insert, update, delete.');
    const events = [];
    for (const e of on) {
        const ev = typeof e === 'string' ? e.toLowerCase() : e;
        if (!EVENTS.includes(ev)) throw new Error(`masterrecord: createGuard on accepts 'insert', 'update' and 'delete', got ${JSON.stringify(e)}.`);
        if (!events.includes(ev)) events.push(ev);
    }
    if (typeof spec.message !== 'string' || !spec.message.trim()) throw new Error('masterrecord: createGuard requires a message (the error a refused write raises).');
    if (spec.message.length > MESSAGE_MAX) throw new Error(`masterrecord: createGuard message is at most ${MESSAGE_MAX} characters (MySQL's limit, kept on every engine).`);
    if ([...spec.message].some(ch => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) throw new Error('masterrecord: createGuard message must not contain control characters.');
    if (spec.message.includes(PG_TAG)) throw new Error(`masterrecord: createGuard message must not contain ${PG_TAG}.`);
    if (spec.refuseWhen === undefined) throw new Error('masterrecord: createGuard requires refuseWhen (true, or a condition).');
    checkCondition(spec.refuseWhen);
    for (const key of Object.keys(spec)) {
        if (!['tableName', 'name', 'on', 'refuseWhen', 'message'].includes(key)) throw new Error(`masterrecord: createGuard has no option '${key}'.`);
    }
    return { tableName, name, events, refuseWhen: spec.refuseWhen, message: spec.message };
}

// The PostgreSQL function body is dollar-quoted with this tag: no value or message may contain it.
const PG_TAG = '$mr_guard$';

/** What compares a column with one value. */
const COMPARISONS = { equals: '=', notEquals: '<>', greaterThan: '>', atLeast: '>=', lessThan: '<', atMost: '<=' };
const LISTS = { in: 'IN', notIn: 'NOT IN' };
const OPERATORS = [...Object.keys(COMPARISONS), ...Object.keys(LISTS), 'isNull'];

function checkValue(v) {
    if (typeof v === 'string' && v.includes(PG_TAG)) throw new Error(`masterrecord: guard values must not contain ${PG_TAG}.`);
    if (typeof v === 'string' || typeof v === 'boolean') return;
    if (typeof v === 'number' && Number.isFinite(v)) return;
    throw new Error(`masterrecord: guard values are strings, finite numbers or booleans (use isNull for NULL), got ${JSON.stringify(v)}.`);
}

function checkCondition(c, opts = {}) {
    const what = opts.what || 'guard';
    if (c === true) { if (opts.noTrue) throw new Error(`masterrecord: an index where takes a condition, not true (leave where out for a full index).`); return; }
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
        throw new Error(`masterrecord: guard condition must be true or an object, got ${JSON.stringify(c)}.`);
    }
    const keys = Object.keys(c);
    if ('column' in c) {
        ident(c.column, 'column');
        const ops = keys.filter(k => k !== 'column');
        if (ops.length !== 1 || !OPERATORS.includes(ops[0])) {
            throw new Error(`masterrecord: a guard column condition takes exactly one of ${OPERATORS.join(', ')}: ${JSON.stringify(c)}.`);
        }
        if (ops[0] === 'isNull') { if (typeof c.isNull !== 'boolean') throw new Error('masterrecord: guard isNull is true or false.'); }
        else if (ops[0] in LISTS) {
            if (!Array.isArray(c[ops[0]]) || !c[ops[0]].length) throw new Error(`masterrecord: guard ${ops[0]} takes a non-empty list of values.`);
            c[ops[0]].forEach(checkValue);
        }
        else checkValue(c[ops[0]]);
        return;
    }
    if (keys.length !== 1) throw new Error(`masterrecord: a guard condition has one key (column, exists, notExists, all, any, not): ${JSON.stringify(c)}.`);
    const [k] = keys;
    if (k === 'exists' || k === 'notExists') {
        if (opts.noExists) throw new Error(`masterrecord: an index where cannot use ${k} (a partial index reads its own row only): use column, all, any, not.`);
        const e = c[k];
        if (!e || typeof e !== 'object') throw new Error(`masterrecord: guard ${k} takes { tableName, match }.`);
        ident(e.tableName, `${k}.tableName`);
        const pairs = e.match && typeof e.match === 'object' ? Object.entries(e.match) : [];
        if (!pairs.length) throw new Error(`masterrecord: guard ${k}.match names at least one { theirColumn: 'newRowColumn' } pair.`);
        for (const [theirs, mine] of pairs) { ident(theirs, `${k}.match column`); ident(mine, `${k}.match column`); }
        for (const key of Object.keys(e)) if (!['tableName', 'match'].includes(key)) throw new Error(`masterrecord: guard ${k} has no option '${key}'.`);
        return;
    }
    if (k === 'all' || k === 'any') {
        if (!Array.isArray(c[k]) || !c[k].length) throw new Error(`masterrecord: guard ${k} takes a non-empty array of conditions.`);
        c[k].forEach(x => checkCondition(x, { ...opts, noTrue: false }));
        return;
    }
    if (k === 'not') { checkCondition(c.not, { ...opts, noTrue: false }); return; }
    throw new Error(`masterrecord: unknown ${what} condition '${k}' (column, ${opts.noExists ? '' : 'exists, notExists, '}all, any, not).`);
}

const DIALECTS = {
    sqlite: {
        q: (n) => `"${n}"`,
        str: (s) => `'${s.replace(/'/g, "''")}'`,
        bool: (b) => (b ? '1' : '0'),
    },
    postgres: {
        q: (n) => `"${n}"`,
        str: (s) => `'${s.replace(/'/g, "''")}'`,   // standard_conforming_strings: backslashes are literal
        bool: (b) => (b ? 'TRUE' : 'FALSE'),
    },
    mysql: {
        q: (n) => `\`${n}\``,
        str: (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`,
        bool: (b) => (b ? 'TRUE' : 'FALSE'),
    },
};

/** A checked value as the dialect's literal. */
export const literalSql = (value, dialect) => literal(DIALECTS[dialect], value);

function literal(d, v) {
    if (typeof v === 'string') return d.str(v);
    if (typeof v === 'boolean') return d.bool(v);
    return String(v);
}

/**
 * The condition as SQL over `row` ('NEW', 'OLD', or '' for the row itself, as
 * in an index predicate), or null for `true` (always).
 */
export function conditionSql(c, dialect, row = 'NEW') {
    const d = DIALECTS[dialect];
    const ref = (col) => (row ? `${row}.${d.q(col)}` : d.q(col));
    if (c === true) return null;
    const walk = (x) => {
        if (x === true) return '1=1';
        if ('column' in x) {
            const col = ref(x.column);
            if ('isNull' in x) return `${col} IS ${x.isNull ? '' : 'NOT '}NULL`;
            const op = Object.keys(x).find(k => k !== 'column');
            if (op in LISTS) return `${col} ${LISTS[op]} (${x[op].map(v => literal(d, v)).join(', ')})`;
            return `${col} ${COMPARISONS[op]} ${literal(d, x[op])}`;
        }
        if (x.exists || x.notExists) {
            const e = x.exists || x.notExists;
            const t = d.q(e.tableName);
            const where = Object.entries(e.match).map(([theirs, mine]) => `${t}.${d.q(theirs)} = ${ref(mine)}`).join(' AND ');
            return `${x.notExists ? 'NOT ' : ''}EXISTS (SELECT 1 FROM ${t} WHERE ${where})`;
        }
        if (x.all) return `(${x.all.map(walk).join(' AND ')})`;
        if (x.any) return `(${x.any.map(walk).join(' OR ')})`;
        return `NOT (${walk(x.not)})`;
    };
    return walk(c);
}

/**
 * A checked condition with its columns under the names that `called(tableName, name)` gives them;
 * tableName is null for a column of the row itself.
 */
export function withColumns(c, called) {
    if (c === true) return c;
    if ('column' in c) return { ...c, column: called(null, c.column) };
    if ('not' in c) return { not: withColumns(c.not, called) };
    const [[key, value]] = Object.entries(c);
    if (Array.isArray(value)) return { [key]: value.map(one => withColumns(one, called)) };
    return { [key]: { ...value, match: Object.fromEntries(Object.entries(value.match).map(([theirs, mine]) => [called(value.tableName, theirs), called(null, mine)])) } };
}

/** Statements that drop a guard (and any trigger an earlier createGuard of that name made). */
export function dropGuardStatements(spec, dialect) {
    const d = DIALECTS[dialect];
    if (dialect === 'postgres') {
        return [
            `DROP TRIGGER IF EXISTS ${d.q(spec.name)} ON ${d.q(spec.tableName)}`,
            `DROP FUNCTION IF EXISTS ${d.q(spec.name)}()`,
        ];
    }
    return EVENTS.map(ev => `DROP TRIGGER IF EXISTS ${d.q(`${spec.name}_${ev}`)}`);
}

/** Statements that create a guard (after dropGuardStatements). */
export function createGuardStatements(spec, dialect) {
    const d = DIALECTS[dialect];
    const rowOf = (ev) => (ev === 'delete' ? 'OLD' : 'NEW');
    const condFor = (ev) => conditionSql(spec.refuseWhen, dialect, rowOf(ev));
    const msg = literal(d, spec.message);
    const table = d.q(spec.tableName);
    if (dialect === 'postgres') {
        const fn = d.q(spec.name);
        const raise = `RAISE EXCEPTION USING MESSAGE = ${msg};`;
        const check = (cond) => (cond ? `IF ${cond} THEN ${raise} END IF;` : raise);
        const writes = spec.events.filter(e => e !== 'delete');
        const deletes = spec.events.includes('delete');
        let body;
        if (!deletes) body = `${check(condFor('insert'))} RETURN NEW;`;
        else if (!writes.length) body = `${check(condFor('delete'))} RETURN OLD;`;
        // A BEFORE DELETE trigger must return OLD (NULL would skip the delete), and NEW is NULL there.
        else body = `IF TG_OP = 'DELETE' THEN ${check(condFor('delete'))} RETURN OLD; END IF; ${check(condFor('insert'))} RETURN NEW;`;
        return [
            `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS ${PG_TAG} BEGIN ${body} END; ${PG_TAG}`,
            `CREATE TRIGGER ${fn} BEFORE ${spec.events.map(e => e.toUpperCase()).join(' OR ')} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
        ];
    }
    if (dialect === 'mysql') {
        const signal = `SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = ${msg};`;
        return spec.events.map(ev => { const cond = condFor(ev); return `CREATE TRIGGER ${d.q(`${spec.name}_${ev}`)} BEFORE ${ev.toUpperCase()} ON ${table} FOR EACH ROW BEGIN ${cond ? `IF ${cond} THEN ${signal} END IF;` : signal} END`; });
    }
    return spec.events.map(ev => { const cond = condFor(ev); return `CREATE TRIGGER ${d.q(`${spec.name}_${ev}`)} BEFORE ${ev.toUpperCase()} ON ${table}${cond ? ` WHEN ${cond}` : ''} BEGIN SELECT RAISE(ABORT, ${msg}); END`; });
}

/**
 * Check a partial-index condition (1.43.0): the guard condition language
 * without exists/notExists, over the indexed row's own columns.
 *   { column, equals | notEquals | greaterThan | atLeast | lessThan | atMost: value } | { column, in | notIn: [...] }
 *   | { column, isNull: bool } | { all | any: [...] } | { not: cond }
 */
export function normalizeIndexPredicate(where, indexName) {
    if (where === true) throw new Error(`masterrecord: index '${indexName}' where takes a condition, not true (leave where out for a full index).`);
    if (!where || typeof where !== 'object' || Array.isArray(where)) {
        throw new Error(`masterrecord: index '${indexName}' where must be a condition object such as { column: 'key', isNull: false }.`);
    }
    checkCondition(where, { what: 'index where', noExists: true, noTrue: true });
    return where;
}

/** A checked partial-index condition as the dialect's predicate (columns unqualified). */
export function predicateSql(where, dialect) {
    return conditionSql(where, dialect, '');
}

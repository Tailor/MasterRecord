/**
 * The rules (CHECK) of a table: which ones it has, and which of them a check() of the class made.
 *
 * A check() without a name gets one from the database, and MySQL and PostgreSQL keep it in words of
 * their own: `kind IN ('a', 'b')` is `(kind)::text = ANY (ARRAY['a'::character varying, …])` there.
 * What stays the same are the columns, the values and the comparisons in it, so a rule is
 * recognised by those, and by their order.
 */
import { tokenize, syntaxOf, tableDefinitions, isTableClause } from './dropNotNull.js';

const isPunct = (t, value) => !!t && t.kind === 'punct' && t.value === value;
const word = (t) => (t && t.kind === 'word' ? t.value.toUpperCase() : '');
const small = (name) => String(name).toLowerCase();

const CLAUSES = new Set(['CONSTRAINT', 'PRIMARY', 'NOT', 'NULL', 'UNIQUE', 'CHECK', 'DEFAULT', 'COLLATE', 'REFERENCES', 'GENERATED', 'AS']);

/**
 * What stands after the name and the type in a column definition, given as its tokens:
 * { kind, name, from, to, open }. `from` and `to` are places in the tokens, `open` that of the
 * first parenthesis.
 */
export function clausesOf(def) {
    const past = (at) => {
        if (!isPunct(def[at], '(')) return at + 1;
        let depth = 0;
        for (; at < def.length; at++) {
            if (isPunct(def[at], '(')) depth++;
            else if (isPunct(def[at], ')') && --depth === 0) return at + 1;
        }
        return at;
    };
    // Not a clause of its own: ON DELETE SET NULL, NOT DEFERRABLE, GENERATED ALWAYS AS.
    const begins = (at) => CLAUSES.has(word(def[at])) && !['SET', 'ALWAYS'].includes(word(def[at - 1])) && !(word(def[at]) === 'NOT' && word(def[at + 1]) === 'DEFERRABLE');
    const next = (at) => { while (at < def.length && !begins(at)) at = past(at); return at; };
    const clauses = [];
    let at = next(1);
    while (at < def.length) {
        const from = at;
        const name = word(def[at]) === 'CONSTRAINT' ? def[at + 1]?.value ?? null : null;
        if (name !== null) at += 2;
        const kind = word(def[at++]);
        const open = def.findIndex((t, i) => i >= at && isPunct(t, '('));
        if (kind === 'NOT') at++;                               // NULL
        else if (kind === 'DEFAULT') { if (isPunct(def[at], '-') || isPunct(def[at], '+')) at++; at = past(at); }
        at = next(at);
        clauses.push({ kind, name, from, to: at, open: open >= 0 && open < at ? open : null, close: open >= 0 && open < at ? past(open) - 1 : null });
    }
    return clauses;
}

/** The rules in one definition of a table: { name, column (null in one of the table), sql, start, end }. */
export function checksOf(sql, def) {
    const ofTable = isTableClause(def);
    // A clause of the table reads as that of a column without its name.
    const tokens = ofTable ? [null, ...def] : def;
    return clausesOf(tokens).filter(c => c.kind === 'CHECK' && c.open !== null).map(c => ({
        name: c.name, column: ofTable ? null : def[0].value,
        sql: sql.slice(tokens[c.open].end, tokens[c.close].start).trim(),
        start: tokens[c.from].start, end: tokens[c.to - 1].end,
    }));
}

/** Those in the text of a table. */
export function checksIn(sql, dialect) {
    return tableDefinitions(sql, syntaxOf(dialect)).flatMap(def => checksOf(sql, def));
}

const SIGNS = '<>=!~+*/%|';
const AS_SIGNS = { IN: ['='], LIKE: ['~~'], BETWEEN: ['>=', '<='], AND: ['AND'], OR: ['OR'] };
const OPPOSITE = { '=': '<>', '~~': '!~~' };

/** Can this be the name of a column? Before a parenthesis it is a function, and after a colon the type of a value. */
const isColumn = (tokens, i) => (tokens[i].kind === 'ident' || (tokens[i].kind === 'word' && !isPunct(tokens[i + 1], '('))) && !isPunct(tokens[i - 1], ':');

/** The columns of `columns` that a rule names, in small letters. */
export const columnsOf = (sql, columns, dialect) => JSON.parse(meaningOf(sql, columns, dialect).columns);

/** The columns, the values and the comparisons in a rule, each as one text. `columns`: those of its table. */
export function meaningOf(sql, columns, dialect) {
    const known = new Set([...columns].map(small));
    const found = { columns: new Set(), values: new Set(), signs: new Set() };
    const tokens = tokenize(sql, syntaxOf(dialect));
    // PostgreSQL has -5 as '-5'::integer, and MySQL as -(5).
    const value = (text) => { for (const part of /^-?\d+(\.\d+)?$/.test(text) ? text.replace('-', '').split('.') : [text]) found.values.add(part); };
    const isSign = (t) => !!t && t.kind === 'punct' && SIGNS.includes(t.value);
    tokens.forEach((t, i) => {
        const before = tokens[i - 1];
        if (t.kind === 'string') return value(dialect === 'mysql' ? t.value.replace(/\\(.)/gs, '$1') : t.value);
        if (isSign(t)) {
            if (isSign(before) && before.end === t.start) return;
            let sign = t.value;
            for (let j = i + 1; isSign(tokens[j]) && tokens[j].start === tokens[j - 1].end; j++) sign += tokens[j].value;
            found.signs.add(sign === '!=' ? '<>' : sign);
        } else if (t.kind === 'word' && /^\d/.test(t.value)) value(t.value);
        else if (known.has(small(t.value)) && isColumn(tokens, i)) found.columns.add(small(t.value));
        else for (const sign of AS_SIGNS[word(t)] || []) found.signs.add(word(before) === 'NOT' ? OPPOSITE[sign] || sign : sign);
    });
    const signs = [...found.signs].filter(sign => !['AND', 'OR'].includes(sign));
    return { ...Object.fromEntries(Object.entries(found).map(([key, set]) => [key, JSON.stringify([...set].sort())])), order: JSON.stringify([[...found.columns], [...found.values], signs]) };
}

/** SQL in which some columns are called otherwise. `called`: name in small letters -> its name now. */
export function withNames(sql, called, dialect) {
    if (!sql || !called.size) return sql;
    const quote = dialect === 'mysql' ? '`' : '"';
    const tokens = tokenize(sql, syntaxOf(dialect));
    let text = sql;
    for (let i = tokens.length - 1; i >= 0; i--) {
        const t = tokens[i];
        const name = isColumn(tokens, i) && called.get(small(t.value));
        if (name) text = text.slice(0, t.start) + quote + name + quote + text.slice(t.end);
    }
    return text;
}

/** a > 0 AND b < 9 has all that a < 9 AND b > 0 has, but in another order. */
const saysTheSame = (a, b) => a.signs === b.signs && a.order === b.order;

/** Has the table this rule? One with a name is there when its name says the same. */
export function hasCheck(rules, { check, checkName }, columns, dialect) {
    const wanted = meaningOf(check, columns, dialect);
    return rules.some(rule => (!checkName || (rule.name && small(rule.name) === small(checkName))) && saysTheSame(meaningOf(rule.sql, columns, dialect), wanted));
}

/**
 * The rules of a table that a check() of the class stands for: the one of its name, or else the one
 * that says the same. When there is none, the only one without a name of its own over the same
 * columns: until 1.60.2 a rule that changed in the class stayed as it was in the database.
 *
 * @param {{ name: string|null, auto: boolean, column?: string|null, sql: string }[]} rules - Those of the
 *   table. auto: the database gave the name
 * @param {{ tableName: string, name?: string, check?: string, checkName?: string }} wanted
 * @param {string[]} others - What the rules of the other columns of the class say
 */
export function findChecks(rules, wanted, columns, dialect, others = []) {
    const { tableName, name, check, checkName } = wanted;
    const named = checkName ? rules.filter(rule => rule.name && small(rule.name) === small(checkName)) : [];
    if (named.length || !check) return named;
    const about = meaningOf(check, columns, dialect);
    const all = rules.map(rule => ({ rule, meaning: meaningOf(rule.sql, columns, dialect) }));
    const autoFirst = (found) => (found.some(f => f.rule.auto) ? found.filter(f => f.rule.auto) : found).map(f => f.rule);
    // More than one when an older version added it again.
    const same = all.filter(({ meaning }) => saysTheSame(meaning, about));
    if (same.length) return autoFirst(same);
    // The database may compare in another way: NOT (a = b) is a <> b on MySQL.
    const alike = all.filter(({ meaning }) => meaning.columns === about.columns && meaning.values === about.values);
    if (alike.length === 1) return [alike[0].rule];
    const taken = others.map(sql => meaningOf(sql, columns, dialect));
    const left = all.filter(({ rule, meaning }) => rule.auto && !taken.some(other => saysTheSame(meaning, other))
        && (rule.column ? !!name && small(rule.column) === small(name) : meaning.columns === about.columns)).map(f => f.rule);
    if (left.length > 1) throw new Error(`masterrecord: dropCheck — '${tableName}' has more than one rule that can be CHECK (${check}): ${left.map(rule => rule.name || rule.sql).join(', ')}. Say which with checkName.`);
    return left;
}

/** The text of a table with one more rule: in the definition of its column, or after all others. */
export function withCheck(sql, column, clause) {
    const definitions = tableDefinitions(sql);
    const own = column ? definitions.find(def => !isTableClause(def) && small(def[0].value) === small(column)) : null;
    const end = (own || definitions.at(-1)).at(-1).end;
    return `${sql.slice(0, end)}${own ? '' : ','}${clause}${sql.slice(end)}`;
}

/** The text of a table without these rules, as checksIn() has them. */
export function withoutChecks(sql, rules) {
    let text = sql;
    for (const { column, start, end } of [...rules].sort((a, b) => b.start - a.start)) {
        text = text.slice(0, start).replace(column === null ? /,\s*$/ : /\s*$/, '') + text.slice(end);
    }
    return text;
}

/** MySQL: the rules of a table. SHOW CREATE TABLE has each on a line of its own, with its name. */
export async function mysqlChecks(query, tableName) {
    const [row] = await query(`SHOW CREATE TABLE \`${tableName}\``, []);
    const text = row && (row['Create Table'] || Object.values(row)[1]);
    return text ? checksIn(String(text), 'mysql').filter(rule => rule.name).map(({ name, sql }) => ({ name, sql, auto: isAuto(name, 'mysql') })) : [];
}

const TABLE = 'to_regclass(quote_ident($1))';
const columnsIn = (from) => `ARRAY(SELECT DISTINCT a.attname::text FROM ${from})`;

/**
 * PostgreSQL: what stands on the columns of a table, as the statements that make it again.
 * constraints: { name, type, sql, columns }, without the primary key; indexes: { name, sql, columns },
 * without those of a constraint.
 */
export async function postgresObjects(query, tableName) {
    return {
        constraints: await query(`SELECT c.conname::text AS name, c.contype::text AS type, pg_get_constraintdef(c.oid) AS sql,
            ${columnsIn('unnest(c.conkey) k JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k')} AS columns
            FROM pg_constraint c WHERE c.conrelid = ${TABLE} AND c.contype IN ('c', 'f', 'u', 'x') ORDER BY c.oid`, [tableName]),
        indexes: await query(`SELECT i.relname::text AS name, pg_get_indexdef(i.oid) AS sql,
            ${columnsIn(`pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                WHERE d.classid = 'pg_class'::regclass AND d.objid = i.oid AND d.refclassid = 'pg_class'::regclass AND d.refobjid = ix.indrelid AND d.refobjsubid > 0`)} AS columns
            FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid
            WHERE ix.indrelid = ${TABLE} AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid AND c.conrelid = ix.indrelid AND c.contype IN ('p', 'u', 'x'))
            ORDER BY i.relname`, [tableName]),
    };
}

/** Did the database make up this name? */
export const isAuto = (name, dialect) => (name ? (dialect === 'mysql' ? /_chk_\d+$/i : /_check\d*$/).test(name) : true);

/** The name that a rule without one gets. `columns`: those in the rule; `taken`: the names there are; `kind`: 'key' for a UNIQUE on PostgreSQL. */
export function nameOfCheck(dialect, tableName, columns, taken, kind = 'check') {
    if (dialect === 'mysql') {
        const own = `${tableName}_chk_`;
        const numbers = taken.filter(name => name && small(name).startsWith(small(own))).map(name => name.slice(own.length)).filter(rest => /^\d+$/.test(rest));
        return `${own}${1 + Math.max(0, ...numbers.map(Number))}`;
    }
    // As PostgreSQL's makeObjectName(): the longer of the two is cut until all fits in 63 bytes.
    for (let n = 0; ; n++) {
        const label = `${kind}${n || ''}`;
        let [table, column] = [tableName, columns.length === 1 ? columns[0] : null].map(part => (part === null ? null : Buffer.from(part)));
        const over = () => table.length + 1 + (column ? column.length + 1 : 0) + label.length > 63;
        while (over()) { if (!column || table.length > column.length) table = table.subarray(0, -1); else column = column.subarray(0, -1); }
        const name = [table, column, label].filter(part => part !== null).join('_');
        if (!taken.includes(name)) return name;
    }
}

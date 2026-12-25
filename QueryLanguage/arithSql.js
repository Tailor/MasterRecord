/**
 * What a lambda works out for a row, in a condition or as a value of its own:
 *
 *   b.used + b.held + $$ <= b.limit_tokens
 *   $$ > b.used
 *   (r.nickname ?? r.name) == $$          the first one that has a value
 *   r.title.length > 80                   the number of characters of a text
 *   r.email.toLowerCase() == $$           LOWER(), answered from an index over { column: 'email', lower: true }
 *   a.room_id == b.room_id                columns of two tables, in a join
 *
 * A side is terms joined by + - or *, or several of them joined by `??`: a column,
 * a column's `.length` or `.toLowerCase()`, a placeholder (`?`, `$1`, or `$$` where the values come
 * later), a number, a text, true or false, or a side in parentheses. The terms are
 * written in the order given, so SQL's precedence is the same as JavaScript's and
 * the placeholders keep their order. Division is refused: integer division differs
 * between SQLite, MySQL and PostgreSQL.
 *
 * What stands in the lambda is written into the SQL as it is, so that
 * `(r.scope ?? '') == $$` is answered from an index over { column: 'scope', ifNull: '' }.
 *
 * As in SQL, a NULL term makes the whole sum NULL, and the comparison false.
 */
import { textSql, booleanSql } from './literalSql.js';
import { quotedValue } from './lambdaText.js';
import { relationOfColumn } from '../parentLinks.js';

const CMP = /^(.*?)\s*(===|!==|==|!=|<=|>=|<|>)\s*(.*)$/s;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PARAM = /^(\?|\$\d+|\$\$)$/;
const NUMBER = /^-?\d+(\.\d+)?$/;
const WHOLE_TYPES = new Set(['integer', 'int', 'bigint']);

function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** What the class says about a column; a foreign key is known by its own name or by the relation's. */
export function fieldOf(entity, name) {
    return entity[name] || entity[relationOfColumn(entity, name)?.field];
}

/**
 * The terms of a side, or null when it is none.
 * @param {string} text
 * @param {string[]} names    the tables that it may name
 * @param {Array}  [quoted]   the quoted texts that were taken out of the lambda (see lambdaText.js)
 */
export function readSide(text, names, quoted = []) {
    const column = new RegExp(`^(${names.map(escapeRegExp).join('|')})\\.([A-Za-z_][A-Za-z0-9_]*)(\\.length|\\.toLowerCase\\(\\s*\\))?(?![\\w.(])`);
    let rest = String(text);
    const take = (re) => {
        const m = re.exec(rest);
        if (m) rest = rest.slice(m[0].length);
        return m;
    };
    const space = () => { rest = rest.trimStart(); };

    const term = () => {
        space();
        let m;
        if ((m = take(column))) return { table: m[1], column: m[2], ...(m[3] ? { [m[3] === '.length' ? 'length' : 'lower']: true } : {}) };
        if ((m = take(/^(?:\$\$|\$\d+|\?(?!\?))/))) return { param: m[0] };
        if ((m = take(/^-?\d+(?:\.\d+)?(?![\w.])/))) return { number: m[0] };
        if ((m = take(/^(true|false)(?!\w)/))) return { bool: m[1] === 'true' };
        if ((m = /^'[^']*'/.exec(rest)) && quotedValue(m[0], quoted) !== undefined) {
            rest = rest.slice(m[0].length);
            return { text: quotedValue(m[0], quoted) };
        }
        if (take(/^\(/)) {
            const inner = side();
            space();
            return inner && take(/^\)/) ? { group: inner } : null;
        }
        return null;
    };
    const sum = () => {
        const terms = [];
        for (;;) {
            const next = term();
            if (!next) return null;
            terms.push(next);
            space();
            const op = take(/^[+\-*]/);
            // Numbers are reckoned with; a text joined by + would be something else on every engine.
            if (!op) return terms.length > 1 && terms.some((t) => t.text !== undefined || t.bool !== undefined || t.lower) ? null : terms;
            terms.push({ op: op[0] });
        }
    };
    const side = () => {
        const choices = [];
        do {
            const next = sum();
            if (!next) return null;
            choices.push(next);
            space();
        } while (take(/^\?\?/));
        return choices.length > 1 ? [{ first: choices }] : choices[0];
    };

    const read = side();
    return read && !rest.trim() ? unwrapped(read) : null;
}

/** `((a + b))` -> `a + b`: parentheses round a whole side say nothing. */
function unwrapped(side) {
    let s = side;
    while (s.length === 1 && s[0].group) s = s[0].group;
    return s;
}

/** Every column that a side names, in the order written. */
export function columnsIn(side) {
    return side.flatMap((t) => (t.column ? [t] : t.group ? columnsIn(t.group) : t.first ? t.first.flatMap(columnsIn) : []));
}

/** Whether there is more to a side than one column. */
export const isPlainColumn = (side) => side.length === 1 && Boolean(side[0].column) && !side[0].length && !side[0].lower;

/**
 * Read one condition. Returns { op, left, right }, or null when the condition is a
 * plain `entity.field op value` (the usual path reads it); throws when it holds
 * arithmetic or a left side masterrecord cannot read, so a condition is never
 * dropped or read as something else.
 *
 * @param {string}          segment  one condition, without && and ||
 * @param {string|string[]} names    the table it is about; of several, the condition is always given back
 * @param {Array}           [quoted] the quoted texts of the lambda
 */
export function parseArithmetic(segment, names, quoted = []) {
    const tables = [].concat(names);
    const refuse = () => {
        throw new Error(`masterrecord: cannot read the condition '${String(segment).trim()}'. `
            + `A side may be a column of '${tables.join("' or '")}', its .length or .toLowerCase(), $$, a number or a text, joined by + - * or ??, with parentheses (no division${tables.length > 1 ? '' : ', no other tables'}).`);
    };
    const m = String(segment).trim().match(CMP);
    if (!m) {
        // `r.a ?? r.b` and `r.title.length` alone say nothing that is true or false in SQL.
        if (tables.length > 1 || /\?\?|\.\w+\.length\s*$/.test(segment)) refuse();
        return null;
    }
    const [, leftText, op, rightText] = m;
    const left = readSide(leftText, tables, quoted);
    if (left && rightText.trim() === 'null' && !(tables.length === 1 && isPlainColumn(left))) {
        if (!/^[=!]=/.test(op)) refuse();
        return { op, left, right: [{ nil: true }] };
    }
    const right = readSide(rightText, tables, quoted);
    if (left && right) {
        const plain = tables.length === 1 && isPlainColumn(left) && right.length === 1 && !right[0].first && !right[0].group && !right[0].length && !right[0].lower;
        return plain ? null : { op, left, right };
    }
    if (tables.length > 1) refuse();
    const plainLeft = new RegExp(`^${escapeRegExp(tables[0])}\\.[\\w.$]+(?:\\(.*\\))?$`).test(leftText.trim());
    const rightBare = String(rightText).replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''");
    const rightHasArithmetic = /[+*/]|\?\?|\s-\s/.test(rightBare);
    if (!plainLeft || /\.length$/.test(leftText.trim()) || (rightHasArithmetic && !/^\s*''\s*$/.test(rightBare))) refuse();
    return null;
}

const SQL_OPS = { '==': '=', '===': '=', '!=': '<>', '!==': '<>', '<': '<', '>': '>', '<=': '<=', '>=': '>=' };

/** The column that says what kind of values a side has: its first one, and a whole number for a length. */
function kindOf(sides, w) {
    const first = sides.flatMap(columnsIn)[0];
    if (!first) return undefined;
    return first.length ? { type: 'integer' } : w.column(first).def;
}

/** Whether every column of the sides is one of whole numbers. */
function allWhole(sides, w) {
    const columns = sides.flatMap(columnsIn);
    return columns.length > 0 && columns.every((c) => c.length || WHOLE_TYPES.has(w.column(c).def?.type));
}

/**
 * A side as SQL.
 *
 * `w` says how: { db, column(term) -> { sql, def }, param(placeholder, { def, whole }) -> SQL }.
 * `column` gives the qualified and quoted column with what the class says about it.
 */
export function sideSql(side, w, about = [side]) {
    const def = kindOf(about, w);
    const whole = w.db === 'postgres' && allWhole(about, w);
    // A sum has no column type: beside it SQLite compares the text '2' as a text, which is larger than any number.
    const reckons = (s) => s.length > 1 || s.some((t) => (t.group ? reckons(t.group) : t.first ? t.first.some(reckons) : false));
    const reckoned = about.some(reckons);

    const termSql = (t, beside) => {
        if (t.op) return t.op;
        if (t.column) {
            if (!COLUMN.test(t.column)) throw new Error(`masterrecord: '${t.column}' is not a column name.`);
            const { sql, def: own } = w.column(t);
            if (t.length) return `${w.db === 'sqlite' ? 'LENGTH' : 'CHAR_LENGTH'}(${sql})`;
            if (t.lower) return `LOWER(${sql})`;
            // Two integers can come to more than an integer holds, and PostgreSQL then refuses the query.
            return beside && w.db === 'postgres' && WHOLE_TYPES.has(own?.type) ? `${sql}::bigint` : sql;
        }
        if (t.param) {
            if (!PARAM.test(t.param)) throw new Error('masterrecord: bad placeholder in a condition.');
            const sql = w.param(t.param, { def, whole });
            return reckoned && w.db === 'sqlite' ? `CAST(${sql} AS NUMERIC)` : sql;
        }
        if (t.number !== undefined) {
            if (!NUMBER.test(t.number)) throw new Error('masterrecord: bad number in a condition.');
            return t.number;
        }
        if (t.text !== undefined) return textSql(t.text, w.db);
        if (t.bool !== undefined) return booleanSql(t.bool, def, w.db);
        if (t.first) return `COALESCE(${t.first.map(termsSql).join(', ')})`;
        if (t.group) return `(${termsSql(t.group)})`;
        throw new Error('masterrecord: cannot write a term of a condition.');
    };
    const termsSql = (s) => s.map((t) => termSql(t, s.length > 1)).join(' ');
    return termsSql(side);
}

/** Write a parsed condition; `w` as in sideSql(). */
export function arithSql(arith, w) {
    const op = SQL_OPS[arith.op];
    if (!op) throw new Error(`masterrecord: unknown operator '${arith.op}'.`);
    if (arith.right.length === 1 && arith.right[0].nil) return `(${sideSql(arith.left, w)}) IS ${op === '=' ? '' : 'NOT '}NULL`;
    const about = [arith.left, arith.right];
    return `(${sideSql(arith.left, w, about)}) ${op} (${sideSql(arith.right, w, about)})`;
}

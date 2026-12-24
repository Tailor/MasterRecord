/**
 * Arithmetic in a condition: `b.used + b.held + $$ <= b.limit_tokens`,
 * `$$ > b.used`, `b.held * 2 == b.limit_tokens`.
 *
 * A side is terms joined by + - or *: a column of the query's own entity,
 * a placeholder ($$, already ? or $n when this runs) or a number literal.
 * The terms are written in the order given, so SQL's precedence is the same
 * as JavaScript's and the placeholders keep their order. Division is refused:
 * integer division differs between SQLite, MySQL and PostgreSQL.
 *
 * As in SQL, a NULL term makes the whole side NULL, and the comparison false.
 */

const CMP = /^(.*?)\s*(===|!==|==|!=|<=|>=|<|>)\s*(.*)$/;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readSide(text, entity) {
    const term = new RegExp(`^\\s*(?:${escapeRegExp(entity)}\\.([A-Za-z_][A-Za-z0-9_]*)(?![\\w.(])|(\\?)|\\$(\\d+)|(-?\\d+(?:\\.\\d+)?)(?![\\w.]))\\s*`);
    const out = [];
    let rest = String(text);
    let wantTerm = true;
    while (rest.length) {
        if (wantTerm) {
            const m = rest.match(term);
            if (!m) return null;
            if (m[1] !== undefined) out.push({ column: m[1] });
            else if (m[2] !== undefined) out.push({ param: '?' });
            else if (m[3] !== undefined) out.push({ param: `$${m[3]}` });
            else out.push({ number: m[4] });
            rest = rest.slice(m[0].length);
            wantTerm = false;
        } else {
            const m = rest.match(/^\s*([+\-*])\s*/);
            if (!m) return null;
            out.push({ op: m[1] });
            rest = rest.slice(m[0].length);
            wantTerm = true;
        }
    }
    return wantTerm ? null : out;
}

function stripQuoted(text) {
    return String(text).replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''");
}

/**
 * Read one condition. Returns { op, left, right } for arithmetic, null when
 * the condition is a plain `entity.field op value` (the usual path reads it),
 * and throws when it holds arithmetic or a left side masterrecord cannot read,
 * so a condition is never dropped or read as something else.
 */
export function parseArithmetic(segment, entity) {
    const m = String(segment).trim().match(CMP);
    if (!m) return null;
    const [, leftText, op, rightText] = m;
    const left = readSide(leftText, entity);
    const right = readSide(rightText, entity);
    if (left && right) {
        const plain = left.length === 1 && left[0].column && right.length === 1;
        if (!plain) return { op, left, right };
        return null;
    }
    const plainLeft = new RegExp(`^${escapeRegExp(entity)}\\.[\\w.$]+(?:\\(.*\\))?$`).test(leftText.trim());
    const rightBare = stripQuoted(rightText);
    const rightHasArithmetic = /[+*/]|\s-\s/.test(rightBare);
    if (!plainLeft || (rightHasArithmetic && !/^\s*''\s*$/.test(rightBare))) {
        throw new Error(`masterrecord: cannot read the condition '${String(segment).trim()}'. `
            + `A side may be a column of '${entity}', $$ or a number, joined by + - or * (no division, no other tables).`);
    }
    return null;
}

const SQL_OPS = { '==': '=', '===': '=', '!=': '<>', '!==': '<>', '<': '<', '>': '>', '<=': '<=', '>=': '>=' };

/** Write a parsed arithmetic condition. `col(name, reckoned)` gives the quoted, qualified column (`reckoned`: it is a term of a sum or product), `param(placeholder)` the placeholder as SQL. */
export function arithSql(arith, col, param = (p) => p) {
    const side = (terms) => '(' + terms.map((t) => {
        if (t.op) return t.op;
        if (t.column) {
            if (!COLUMN.test(t.column)) throw new Error(`masterrecord: '${t.column}' is not a column name.`);
            return col(t.column, terms.length > 1);
        }
        if (t.param) {
            if (!/^(\?|\$\d+)$/.test(t.param)) throw new Error('masterrecord: bad placeholder in a condition.');
            return param(t.param);
        }
        if (!/^-?\d+(\.\d+)?$/.test(t.number)) throw new Error('masterrecord: bad number in a condition.');
        return t.number;
    }).join(' ') + ')';
    const op = SQL_OPS[arith.op];
    if (!op) throw new Error(`masterrecord: unknown operator '${arith.op}'.`);
    return `${side(arith.left)} ${op} ${side(arith.right)}`;
}

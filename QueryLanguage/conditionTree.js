/**
 * Conditions with groups nested to any depth: `a && (b || (c && !(d || e)))`.
 *
 * The parser keeps a query's conditions as one flat list, in the order they are
 * written (so the placeholders keep theirs), and gives each condition its
 * `path`: the groups it stands in, from the outside in. A group is
 * { id, op: 'and' | 'or', not }. The outermost list is joined with AND and needs
 * no group of its own. `groupSql` writes the list back with its parentheses, the
 * same way for every engine.
 *
 * Precedence is JavaScript's: `!` first, then `&&`, then `||`.
 */

/** `&&` -> ` and `, `||` -> ` or `, outside quotes: a value such as 'R && D' stays as written. */
export function spellOperators(text) {
    return outsideQuotes(text, (part) => part.replaceAll('&&', ' and ').replaceAll('||', ' or '));
}

/** Runs of whitespace -> one space, outside quotes. */
export function collapseSpaces(text) {
    return outsideQuotes(text, (part) => part.replace(/\s+/g, ' ')).trim();
}

function outsideQuotes(text, change) {
    return String(text).split(/('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)/s)
        .map((part, i) => (i % 2 ? part : change(part))).join('');
}

/** Split `text` on the word `and` / `or` where it stands outside any parentheses and quotes. */
export function splitTopLevel(condition, word) {
    // Padded, so an operator at either end leaves an empty side instead of passing for part of a value.
    const text = ` ${condition} `;
    const out = [];
    const needle = ` ${word} `;
    let start = 0;
    scan(text, (i, depth) => {
        if (depth === 0 && i >= start && text.startsWith(needle, i)) {
            out.push(text.slice(start, i));
            // The closing space may open the next operator: `a and  and b` is still refused as an empty side below.
            start = i + needle.length - 1;
        }
    });
    out.push(text.slice(start));
    return out.map((part) => part.trim());
}

/** `((x))` -> `x`, only where the first parenthesis closes at the end. */
export function stripWrappingParens(text) {
    let t = String(text).trim();
    while (t.startsWith('(') && t.endsWith(')')) {
        let wrapsAll = true;
        scan(t, (i, depth) => { if (depth === 0 && i < t.length - 1) wrapsAll = false; });
        if (!wrapsAll) break;
        t = t.slice(1, -1).trim();
    }
    return t;
}

/** Call `visit(index, depth)` for every character outside quotes; a parenthesis counts from its opening to just before its closing. */
function scan(text, visit) {
    let depth = 0, quote = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === '\\') i++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        visit(i, depth);
    }
}

/**
 * Read `text` (operators spelled ` and ` / ` or `) into its single conditions, in
 * the order written: [{ text, negate, path }].
 */
export function readConditions(text, whole = text) {
    const out = [];
    let nextId = 0;
    const refuse = (why) => { throw new Error(`masterrecord: cannot read the condition '${String(whole).trim()}': ${why}`); };
    const walk = (part, path, not) => {
        const t = stripWrappingParens(part);
        if (!t) refuse('one side of && or || is empty.');
        for (const op of ['or', 'and']) {
            const sides = splitTopLevel(t, op);
            if (sides.length === 1) continue;
            const around = path.length ? path[path.length - 1].op : 'and';
            // `a && (b && c)` is one list; a negated group always keeps its parentheses.
            const inner = not || op !== around ? [...path, { id: ++nextId, op, not }] : path;
            for (const side of sides) walk(side, inner, false);
            return;
        }
        if (t.startsWith('!')) {
            const rest = t.slice(1).trim();
            // `!(…)` and `!!x`. Anything else after `!` is a bare column or a call: `!r.deleted_at`, `!r.status.any($$)`.
            if (!rest.startsWith('!') && !(rest.startsWith('(') && stripWrappingParens(rest) !== rest) && /[=<>]/.test(rest.replace(/'[^']*'|"[^"]*"/g, ''))) {
                refuse(`'!' applies to the column before the comparison. Write !(${rest}) or turn the operator around.`);
            }
            walk(rest, path, !not);
            return;
        }
        out.push({ text: t, negate: not, path });
    };
    if (String(text).trim()) walk(text, [], false);
    return out;
}

/** Write a flat list of conditions with its groups. `toSql(expr)` gives one condition, or null to leave it out. */
export function groupSql(exprs, toSql) {
    let i = 0;
    const list = (depth, inside) => {
        const parts = [];
        while (i < exprs.length && inside(exprs[i].path || [])) {
            const path = exprs[i].path || [];
            if (path.length > depth) {
                const group = path[depth];
                const inner = list(depth + 1, (p) => p.length > depth && p[depth].id === group.id);
                if (!inner.length) continue;
                const sql = inner.length > 1 ? `(${inner.join(group.op === 'or' ? ' OR ' : ' AND ')})` : inner[0];
                parts.push(group.not ? `NOT ${inner.length > 1 ? sql : `(${sql})`}` : sql);
            } else {
                const expr = exprs[i++];
                const sql = toSql(expr);
                if (sql) parts.push(expr.not ? `NOT (${sql})` : sql);
            }
        }
        return parts;
    };
    return list(0, () => true).join(' AND ');
}

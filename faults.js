/**
 * Fault injection for tests (1.43.0): make the next matching statement fail,
 * declaratively, without replacing a context's or an engine's internals.
 *
 *   const fault = ctx.injectFault({ op: 'addColumn', table: 'BuildRun', when: 'after',
 *                                   error: { message: 'lost', code: 'ETIMEDOUT' } });
 *   ... run the code under test ...
 *   fault.hits;      // how many statements it failed
 *   fault.remove();  // stop (also ctx.clearFaults())
 *
 * op       which statements: 'select', 'insert', 'update', 'delete',
 *          'createTable', 'alterTable', 'addColumn', 'dropColumn', 'dropTable',
 *          'createIndex', 'dropIndex', 'ddl' (any CREATE, ALTER or DROP),
 *          'write' (anything but a read), 'any'
 * table    only statements on this table (optional)
 * column   only an addColumn/dropColumn of this column (optional)
 * when     'before' (default): the statement does not run and fails;
 *          'after': the statement runs and then fails, as an acknowledgement
 *          lost on the way back would
 * error    an Error, a message, or { message, code } (default 'masterrecord: injected fault')
 * times    how many statements to fail (default 1; Infinity for every one)
 *
 * The fault belongs to the connection the context uses: a PostgreSQL or MySQL
 * context sharing a pool with others shares its faults with them. Transaction
 * control (BEGIN, COMMIT, ROLLBACK, SAVEPOINT) is never failed.
 */

const OPS = ['select', 'insert', 'update', 'delete', 'createTable', 'alterTable', 'addColumn', 'dropColumn',
    'dropTable', 'createIndex', 'dropIndex', 'ddl', 'write', 'any'];

const IDENT = String.raw`(?:"((?:[^"]|"")+)"|\x60((?:[^\x60]|\x60\x60)+)\x60|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_$]*))`;
const QUAL = String.raw`(?:${IDENT}\s*\.\s*)?${IDENT}`;

function identAt(match, start) {
    // a qualified name has two IDENT groups (4 captures each); the table is the last one found
    const groups = match.slice(start, start + 8);
    const last = groups.slice(4).find(g => g !== undefined);
    const first = groups.slice(0, 4).find(g => g !== undefined);
    return (last ?? first ?? '').replace(/""/g, '"').replace(/``/g, '`');
}

/** The kinds a statement is, and the table (and column) it names. */
export function classifyStatement(sql) {
    const text = String(sql || '').replace(/^\s*(?:(?:--[^\n]*\n)|(?:\/\*[\s\S]*?\*\/)|\s)*/, '');
    const head = text.slice(0, 40).toUpperCase();
    const kinds = new Set(['any']);
    let table = null;
    let column = null;
    const grab = (re) => { const m = re.exec(text); return m ? identAt(m, 1) : null; };
    if (/^(SELECT|WITH|PRAGMA|SHOW|EXPLAIN|VALUES)\b/.test(head)) {
        kinds.add('select');
        table = grab(new RegExp(String.raw`\bFROM\s+${QUAL}`, 'i'));
        return { kinds, table, column };
    }
    kinds.add('write');
    if (/^(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|END)\b/.test(head)) return { kinds: new Set(), table, column };
    if (/^(INSERT|REPLACE)\b/.test(head)) { kinds.add('insert'); table = grab(new RegExp(String.raw`^\w+(?:\s+OR\s+\w+|\s+IGNORE)?\s+INTO\s+${QUAL}`, 'i')); }
    else if (/^UPDATE\b/.test(head)) { kinds.add('update'); table = grab(new RegExp(String.raw`^UPDATE\s+(?:OR\s+\w+\s+)?${QUAL}`, 'i')); }
    else if (/^DELETE\b/.test(head)) { kinds.add('delete'); table = grab(new RegExp(String.raw`^DELETE\s+FROM\s+${QUAL}`, 'i')); }
    else if (/^(CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/.test(head)) {
        kinds.add('ddl');
        let m;
        if ((m = new RegExp(String.raw`^CREATE\s+(?:TEMP(?:ORARY)?\s+|VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${QUAL}`, 'i').exec(text))) { kinds.add('createTable'); table = identAt(m, 1); }
        else if ((m = new RegExp(String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?${QUAL}\s+ON\s+(?:ONLY\s+)?${QUAL}`, 'i').exec(text))) { kinds.add('createIndex'); table = identAt(m, 9); }
        else if ((m = new RegExp(String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${QUAL}`, 'i').exec(text))) {
            kinds.add('alterTable'); table = identAt(m, 1);
            const rest = text.slice(m[0].length);
            const add = new RegExp(String.raw`\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!(?:CONSTRAINT|INDEX|KEY|UNIQUE|PRIMARY|FOREIGN|FULLTEXT|CHECK|SPATIAL)\b)${IDENT}`, 'i').exec(rest);
            const drop = new RegExp(String.raw`\bDROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?(?!(?:CONSTRAINT|INDEX|KEY|PRIMARY|FOREIGN|CHECK)\b)${IDENT}`, 'i').exec(rest);
            if (add) { kinds.add('addColumn'); column = identAt(add, 1); }
            else if (drop) { kinds.add('dropColumn'); column = identAt(drop, 1); }
        }
        else if ((m = new RegExp(String.raw`^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${QUAL}`, 'i').exec(text))) { kinds.add('dropTable'); table = identAt(m, 1); }
        else if ((m = new RegExp(String.raw`^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?${QUAL}(?:\s+ON\s+${QUAL})?`, 'i').exec(text))) {
            kinds.add('dropIndex');
            const on = m.slice(9, 17).some(g => g !== undefined);
            table = on ? identAt(m, 9) : null;
        }
    }
    return { kinds, table, column };
}

function toError(error) {
    if (error instanceof Error) return error;
    if (typeof error === 'string') return new Error(error);
    if (error && typeof error === 'object') {
        const e = new Error(String(error.message || 'masterrecord: injected fault'));
        if (error.code !== undefined) e.code = error.code;
        return e;
    }
    return new Error('masterrecord: injected fault');
}

/** Check a fault spec; returns the normalized fault. */
export function normalizeFault(spec) {
    if (!spec || typeof spec !== 'object') throw new TypeError('masterrecord: injectFault({ op, table?, column?, when?, error?, times? }) takes an object.');
    for (const key of Object.keys(spec)) {
        if (!['op', 'table', 'column', 'when', 'error', 'times'].includes(key)) throw new Error(`masterrecord: injectFault has no option '${key}'.`);
    }
    const op = spec.op === undefined ? 'write' : spec.op;
    if (!OPS.includes(op)) throw new Error(`masterrecord: injectFault op must be one of ${OPS.join(', ')}, got ${JSON.stringify(spec.op)}.`);
    const when = spec.when === undefined ? 'before' : spec.when;
    if (!['before', 'after'].includes(when)) throw new Error(`masterrecord: injectFault when is 'before' or 'after', got ${JSON.stringify(spec.when)}.`);
    const times = spec.times === undefined ? 1 : spec.times;
    if (!(times === Infinity || (Number.isInteger(times) && times >= 1))) throw new Error('masterrecord: injectFault times is a whole number of at least 1, or Infinity.');
    for (const k of ['table', 'column']) {
        if (spec[k] !== undefined && (typeof spec[k] !== 'string' || !spec[k])) throw new Error(`masterrecord: injectFault ${k} is a name.`);
    }
    if (spec.column !== undefined && !['addColumn', 'dropColumn'].includes(op)) throw new Error("masterrecord: injectFault column goes with op 'addColumn' or 'dropColumn'.");
    return { op, table: spec.table ?? null, column: spec.column ?? null, when, error: spec.error, remaining: times, hits: 0 };
}

/** Add a fault to an engine; returns the handle the context hands back. */
export function addFault(engine, fault) {
    (engine.__mrFaults ||= []).push(fault);
    return {
        get hits() { return fault.hits; },
        get remaining() { return fault.remaining; },
        remove() { if (engine.__mrFaults) engine.__mrFaults = engine.__mrFaults.filter(f => f !== fault); },
    };
}

export function clearFaults(engine) {
    if (engine) engine.__mrFaults = [];
}

/**
 * Throw the error of the first fault matching this statement at this point
 * ('before' or 'after'), if any. Engines call it around every statement.
 */
export function checkFault(engine, sql, when) {
    const faults = engine && engine.__mrFaults;
    if (!faults || !faults.length) return;
    let info = null;
    for (const f of faults) {
        if (f.when !== when || f.remaining <= 0) continue;
        info ||= classifyStatement(sql);
        if (!info.kinds.has(f.op)) continue;
        if (f.table && (!info.table || info.table.toLowerCase() !== f.table.toLowerCase())) continue;
        if (f.column && (!info.column || info.column.toLowerCase() !== f.column.toLowerCase())) continue;
        f.remaining -= 1;
        f.hits += 1;
        if (f.remaining <= 0) engine.__mrFaults = engine.__mrFaults.filter(x => x !== f);
        throw toError(f.error);
    }
}

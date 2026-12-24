// The right side of a condition that is written in the lambda itself.
//
//   r.status == 'open'   a quoted text
//   r.level >= 3         a number
//   r.open == true       true or false
//   r.closed_at == null  no value
//
// A lambda is read as text and never run, so a JavaScript variable is no value
// here: only its name can be seen. It has to be passed with $$.

import tools from '../Tools.js';

const TEXT_TYPES = new Set(['string', 'text', 'mediumtext', 'longtext']);

/**
 * Refuse a right side that is neither a value nor a placeholder. Until 1.54.1
 * such a word was compared as a text: `r.n < min` tested against "min", which
 * on SQLite is true for every number.
 *
 * @param {string} arg      the right side, or the text between the brackets of like() and any()
 * @param {string} segment  the condition, for the message
 */
export function assertLiteral(arg, segment){
    const text = String(arg).trim();
    if(text === '' || text === 'null' || text === 'true' || text === 'false') return;
    if(text === '?' || /^\$\d+$/.test(text) || /^__mr\w+__$/.test(text)) return;
    if(/^(['"])(?:(?!\1)[^\\]|\\.|\1\1)*\1$/s.test(text)) return;
    if(Number.isFinite(Number(text))) return;
    throw new Error(`masterrecord: '${text}' in the condition '${segment}' is no value. `
        + 'A condition is read as text and never run, so it cannot see a variable: write $$ and pass the value after the condition.');
}

/** A text as a literal of the database's SQL. In MySQL's the backslash is an escape too. */
export function textSql(value, db){
    const text = tools.escapeSqlLiteral(value);
    return `'${db === 'mysql' ? text.replace(/\\/g, '\\\\') : text}'`;
}

/** `sql` with `change` made to all of it but the quoted texts in it. */
export function outsideTexts(sql, change){
    return String(sql).split(/('(?:[^']|'')*')/).map((part, i) => (i % 2 ? part : change(part))).join('');
}

/** SQL on one line; the space inside a quoted text stays as it is. */
export const onOneLine = (sql) => outsideTexts(sql, (part) => part.replace(/\s+/g, ' ')).trim();

/** The values between the brackets of any(): split at each comma that stands in no quoted text. */
export function splitValues(text){
    return String(text).match(/(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^,'"])+/gs) || [];
}

const NUMBER_TYPES = new Set(['integer', 'int', 'bigint', 'float', 'double', 'decimal']);

/** true or false as the column holds it: as text in a column of text, 1 and 0 in a number and on SQLite and MySQL. */
export function booleanSql(value, fieldDef, db){
    const type = fieldDef ? String(fieldDef.type).toLowerCase() : '';
    if(TEXT_TYPES.has(type) || (db === 'postgres' && !NUMBER_TYPES.has(type))) return `'${value}'`;
    return value ? '1' : '0';
}

/**
 * The list of an any(...) as SQL: `values` as the parser left them (see queryScript.js). A number, true or false that
 * stands in the lambda is written as the column holds it: 5 in a column of text is '5', and true in a number is 1.
 * `param(placeholder)` gives a placeholder as SQL.
 */
export function listSql(values, fieldDef, db, param = (p) => p){
    const type = fieldDef ? String(fieldDef.type).toLowerCase() : '';
    const asText = TEXT_TYPES.has(type) || (db === 'postgres' && type === 'boolean');
    return `(${values.map((value) => {
        if(typeof value === 'object') return textSql(value.text, db);
        if(value === 'true' || value === 'false') return booleanSql(value === 'true', fieldDef, db);
        if(/^\$\d+$/.test(value)) return param(value);
        return asText && /^-?[\d.]/.test(value) ? `'${value}'` : value;
    }).join(', ')})`;
}

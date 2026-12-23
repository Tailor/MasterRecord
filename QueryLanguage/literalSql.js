// The right side of a condition that is written in the lambda itself.
//
//   r.status == 'open'   a quoted text
//   r.level >= 3         a number
//   r.open == true       true or false
//   r.closed_at == null  no value
//
// A lambda is read as text and never run, so a JavaScript variable is no value
// here: only its name can be seen. It has to be passed with $$.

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

/** `'m%'` as the text it stands for; anything else as it is. */
export function unquoted(text){
    const m = /^\s*(['"])(.*)\1\s*$/s.exec(String(text));
    return m ? m[2] : text;
}

/** The values between the brackets of any(): split at each comma that stands in no quoted text. */
export function splitValues(text){
    return String(text).match(/(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^,'"])+/gs) || [];
}

/** true or false as the column holds it: 1 and 0 on SQLite and MySQL, unless the column holds text. */
export function booleanSql(value, fieldDef, db){
    const isText = Boolean(fieldDef) && TEXT_TYPES.has(String(fieldDef.type).toLowerCase());
    if(db === 'postgres' || isText) return `'${value}'`;
    return value ? '1' : '0';
}

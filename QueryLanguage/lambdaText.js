// The quoted texts of a lambda.
//
// A lambda is read as text, step by step, and every step looks for something:
// $$, a call, a column after a dot, && and ||. In a quoted text none of that
// means anything: until 1.61.0 `u.mail.like('%@a.com')` was read as a call on
// the column "com')", and 'US$' as a placeholder without a value. So the quoted
// texts are taken out first and each step sees only a mark in their place.
//
// They are JavaScript texts: 'it\'s' stands for it's and 'C:\\temp' for C:\temp.

const QUOTED = /(['"])((?:(?!\1)[^\\]|\\.|\1\1)*)\1/gs;
const MARK = /'\uE000(\d+)'/g;
const ONE_MARK = /^\s*'\uE000(\d+)'\s*$/;

const LETTERS = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

/** The text that stands between two quotes in a lambda. */
function decoded(body, quote){
    if(!body.includes('\\') && !body.includes(quote)) return body;
    return body.replace(/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|(.))|(['"])\5/gis, (all, long, four, two, char, doubled) => {
        if(doubled) return doubled === quote ? quote : all;      // 'it''s', as in SQL
        const code = long || four || two;
        if(code) return String.fromCodePoint(parseInt(code, 16));
        if(char === '%' || char === '_') return all;             // a like() pattern escapes them with the backslash
        return Object.hasOwn(LETTERS, char) ? LETTERS[char] : char === '\n' ? '' : char;
    });
}

/** `lambda` with a mark for each quoted text, and the list of them: { text, quoted: [{ raw, value }] }. */
export function takeQuoted(lambda){
    const quoted = [];
    if(!/['"]/.test(lambda)) return { text: lambda, quoted };
    const text = lambda.replace(QUOTED, (raw, quote, body) => `'\uE000${quoted.push({ raw, value: decoded(body, quote) }) - 1}'`);
    return { text, quoted };
}

/** The quoted texts back in their places, as they were written. */
export function putQuotedBack(text, quoted){
    return quoted.length ? text.replace(MARK, (mark, i) => quoted[i].raw) : text;
}

/** The text a mark stands for; undefined when `part` is no mark. */
export function quotedValue(part, quoted){
    const m = ONE_MARK.exec(String(part));
    return m ? quoted[m[1]].value : undefined;
}

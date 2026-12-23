// LIKE / ILIKE conditions, the same on SQLite, MySQL and PostgreSQL.
//
//   r.name.like($$)    name LIKE ? ESCAPE '\'
//   r.name.ilike($$)   LOWER(name) LIKE LOWER(?) ESCAPE '\'   (case-insensitive)
//   !r.name.like($$)   NOT LIKE (and !r.name.ilike($$))
//
// Backslash is the escape character on every engine (it already was on
// PostgreSQL and MySQL; SQLite has none unless told), so escapeLike(text)
// makes user text match literally: `%${escapeLike(q)}%`.

import tools from '../Tools.js';

export const LIKE_FUNCS = Object.freeze(['like', 'ilike', 'not like', 'not ilike']);

export function isLikeFunc(func){
    return typeof func === 'string' && LIKE_FUNCS.includes(func.trim().replace(/\s+/g, ' ').toLowerCase());
}

/**
 * @param {string} col   the column, already qualified and quoted
 * @param {string} func  like | ilike | not like | not ilike
 * @param {string} arg   a placeholder (?, $n) or a literal from the lambda
 * @param {'sqlite'|'mysql'|'postgres'} db
 * @param {boolean} [quoted]  arg stood in quotes in the lambda: a text, also when it reads like a placeholder
 */
export function likeSql(col, func, arg, db, quoted = false){
    const f = func.trim().replace(/\s+/g, ' ').toLowerCase();
    const not = f.startsWith('not ') ? 'NOT ' : '';
    const value = !quoted && (arg === '?' || /^\$\d+$/.test(String(arg))) ? arg : `'${tools.escapeSqlLiteral(String(arg))}'`;
    // MySQL string literals treat backslash as an escape themselves, so one backslash is written '\\'.
    const esc = db === 'mysql' ? "'\\\\'" : "'\\'";
    return f.endsWith('ilike')
        ? `LOWER(${col}) ${not}LIKE LOWER(${value}) ESCAPE ${esc}`
        : `${col} ${not}LIKE ${value} ESCAPE ${esc}`;
}

/** Escape % _ and \ so a user's text matches literally inside a like()/ilike() pattern. */
export function escapeLike(text){
    return String(text ?? '').replace(/[\\%_]/g, (c) => `\\${c}`);
}

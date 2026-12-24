/**
 * What a migration does to columns that are there, and which rules it drops, read from the source of
 * its up() without running it.
 *
 * Only a call that says all of it is found, as add-migration writes it and as one does by hand:
 *   await this.dropColumn({ tableName: 'User', name: 'nickname' });
 *   await this.renameColumn({ tableName: 'User', name: 'nick', newName: 'nickname' });
 *   await this.alterColumn({ tableName: 'User', name: 'age', type: 'integer', nullable: true });
 *   await this.dropCheck({ tableName: 'User', name: 'age', check: 'age > 0' });
 *   await this.dropForeignKey({ tableName: 'Post', column: 'author_id' });
 * One with names from a variable is not, and what depends on it stays as it would be without it.
 */
const TEXT = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|${'`'}(?:[^${'`'}\\]|\\[\s\S])*${'`'}`;
const COMMENTS = new RegExp(String.raw`(${TEXT})|//[^\n]*|/\*[\s\S]*?\*/`, 'g');
const INSIDE = String.raw`${TEXT}|[^{}"'${'`'}]`;
// A call that stands in a text is none: texts are passed over first.
const CALLS = new RegExp(String.raw`${TEXT}|\bthis\s*\.\s*(\w+)\s*\(\s*\{((?:${INSIDE}|\{(?:${INSIDE})*\})*)\}\s*\)`, 'g');
const PAIRS = new RegExp(String.raw`(?:^|,)\s*["']?(\w+)["']?\s*:\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')?`, 'g');
const DROPS_OR_RENAMES = ['dropColumn', 'renameColumn'];
// Without one of these, alterColumn() changes the type and leaves all else as it was.
const MORE_THAN_A_TYPE = ['nullable', 'default', 'defaultSql', 'computedSql'];

const codeOf = (up) => String(up ?? '').replace(COMMENTS, (all, text) => text ?? ' ');

/** What one of these calls does; null when it does not say all of it. */
function changeOf(call, spec) {
    // A comma inside a text is not the end of a pair: a text goes with its own.
    const pairs = [...spec.matchAll(PAIRS)];
    const { tableName, name, newName, column, check, checkName } = Object.fromEntries(pairs
        .filter(([, , text]) => text !== undefined).map(([, key, text]) => [key, text.slice(1, -1).replace(/\\(.)/g, '$1')]));
    if (!tableName) return null;
    if (call === 'dropCheck') return check || checkName ? { call, tableName, check, checkName } : null;
    if (call === 'alterColumn' && name && !pairs.some(([, key]) => MORE_THAN_A_TYPE.includes(key))) return { call, tableName, name, onlyType: true };
    if (call === 'dropColumn' || call === 'alterColumn') return name ? { call, tableName, name } : null;
    if (call === 'dropForeignKey') return column ? { call, tableName, name: column } : null;
    return call === 'renameColumn' && name && newName ? { call, tableName, name, newName } : null;
}

/** In the order of the calls. @param {Function|string} up @returns {{ call: string, tableName: string, name?: string, newName?: string, check?: string, checkName?: string, onlyType?: boolean }[]} */
export function columnChanges(up) {
    return [...codeOf(up).matchAll(CALLS)].filter(([, call]) => call).map(([, call, spec]) => changeOf(call, spec)).filter(Boolean);
}

/**
 * The words (in small letters) in the rest of an up(), above all in SQL of its own: a column named there
 * has to be there. null when it drops or renames a column without saying which.
 * @param {Function|string} up @returns {Set<string>|null}
 */
export function otherWords(up) {
    const rest = codeOf(up).replace(CALLS, (all, call, spec) => (!call || (DROPS_OR_RENAMES.includes(call) && !changeOf(call, spec)) ? all : ' '));
    const words = new Set((rest.match(/\w+/g) || []).map(word => word.toLowerCase()));
    return DROPS_OR_RENAMES.some(call => words.has(call.toLowerCase())) ? null : words;
}

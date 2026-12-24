/**
 * Which columns a migration drops, read from the source of its up() without running it.
 *
 * Only a call that names both is found, as add-migration writes it and as one does by hand:
 *   await this.dropColumn({ tableName: 'User', name: 'nickname' });
 * One with names from a variable is not, and what depends on it stays as it would be without it.
 */
const TEXT = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const COMMENTS = new RegExp(String.raw`(${TEXT})|//[^\n]*|/\*[\s\S]*?\*/`, 'g');
// A call that stands in a text is none: texts are passed over first.
const CALLS = new RegExp(String.raw`${TEXT}|\bthis\s*\.\s*dropColumn\s*\(\s*\{((?:${TEXT}|[^{}"'])*)\}`, 'g');
const PAIRS = new RegExp(String.raw`(?:^|,)\s*["']?(\w+)["']?\s*:\s*(${TEXT})?`, 'g');

/** @param {Function|string} up @returns {{ tableName: string, name: string }[]} */
export function droppedColumns(up) {
    const code = String(up ?? '').replace(COMMENTS, (all, text) => text ?? ' ');
    const columns = [];
    for (const [, spec] of code.matchAll(CALLS)) {
        if (spec === undefined) continue;
        const values = {};
        // A comma inside a text is not the end of a pair: a text goes with its own.
        for (const [, key, text] of spec.matchAll(PAIRS)) if (text !== undefined) values[key] = text.slice(1, -1);
        if (values.tableName && values.name) columns.push({ tableName: values.tableName, name: values.name });
    }
    return columns;
}

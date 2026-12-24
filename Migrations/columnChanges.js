/**
 * Which columns a migration drops and renames, and which rules with a name it drops, read from the
 * source of its up() without running it.
 *
 * Only a call that names them is found, as add-migration writes it and as one does by hand:
 *   await this.dropColumn({ tableName: 'User', name: 'nickname' });
 *   await this.renameColumn({ tableName: 'User', name: 'nick', newName: 'nickname' });
 *   await this.dropCheck({ tableName: 'User', checkName: 'ck_user_age' });
 * One with names from a variable is not, and what depends on it stays as it would be without it.
 */
const TEXT = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const COMMENTS = new RegExp(String.raw`(${TEXT})|//[^\n]*|/\*[\s\S]*?\*/`, 'g');
// A call that stands in a text is none: texts are passed over first.
const CALLS = new RegExp(String.raw`${TEXT}|\bthis\s*\.\s*(dropColumn|renameColumn|dropCheck)\s*\(\s*\{((?:${TEXT}|[^{}"'])*)\}`, 'g');
const PAIRS = new RegExp(String.raw`(?:^|,)\s*["']?(\w+)["']?\s*:\s*(${TEXT})?`, 'g');

/** In the order of the calls. A rule has a checkName and no name. @param {Function|string} up @returns {{ tableName: string, name?: string, newName?: string, checkName?: string }[]} */
export function columnChanges(up) {
    const code = String(up ?? '').replace(COMMENTS, (all, text) => text ?? ' ');
    const changes = [];
    for (const [, call, spec] of code.matchAll(CALLS)) {
        if (spec === undefined) continue;
        const values = {};
        // A comma inside a text is not the end of a pair: a text goes with its own.
        for (const [, key, text] of spec.matchAll(PAIRS)) if (text !== undefined) values[key] = text.slice(1, -1);
        const { tableName, name, newName, checkName } = values;
        if (!tableName) continue;
        if (call === 'dropCheck') { if (checkName) changes.push({ tableName, checkName }); continue; }
        if (!name) continue;
        if (call === 'dropColumn') changes.push({ tableName, name });
        else if (newName) changes.push({ tableName, name, newName });
    }
    return changes;
}

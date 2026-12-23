// How the snapshot was before a migration, kept in the migration's own file.
//
// add-migration moves the snapshot on, so remove-migration has to take it back.
// What is kept is only what differs: a snapshot can be large, and most of it is
// the same before and after.

const MARK = '// For remove-migration, the snapshot before this migration: ';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, key) => Object.prototype.hasOwnProperty.call(o, key);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The names of a list of tables; null for any other list. */
function namesOf(list) {
    const names = list.map(e => (isObject(e) ? e.__name : undefined));
    return names.every(n => typeof n === 'string') && new Set(names).size === names.length ? names : null;
}
const byName = (list) => Object.fromEntries(list.map(e => [`:${e.__name}`, e]));

/**
 * What turns `from` into `to`; undefined when nothing does.
 *   { value }           another value
 *   { keys, change }    an object: its keys, in order, when they differ, and what changes in each
 *   { names, change }   a list of tables, found by name
 *   { length, change }  any other list, by place
 */
function difference(from, to) {
    if (same(from, to)) return undefined;
    if (isObject(from) && isObject(to)) {
        const change = {};
        for (const key of Object.keys(to)) {
            const inner = has(from, key) ? difference(from[key], to[key]) : { value: to[key] };
            if (inner) change[key] = inner;
        }
        return same(Object.keys(from), Object.keys(to)) ? { change } : { keys: Object.keys(to), change };
    }
    if (Array.isArray(from) && Array.isArray(to)) {
        const names = namesOf(to);
        if (names && namesOf(from)) return { names, change: difference(byName(from), byName(to)).change };
        const change = {};
        to.forEach((item, i) => {
            const inner = i < from.length ? difference(from[i], item) : { value: item };
            if (inner) change[i] = inner;
        });
        return { length: to.length, change };
    }
    return { value: to };
}

function changed(from, how) {
    if (!how) return from;
    if (has(how, 'value')) return how.value;
    const { change } = how;
    if (how.names) {
        const tables = byName(from);
        return how.names.map(name => changed(tables[`:${name}`], change[`:${name}`]));
    }
    if (has(how, 'length')) return Array.from({ length: how.length }, (_, i) => changed(from[i], change[i]));
    return Object.fromEntries((how.keys || Object.keys(from)).map(key => [key, changed(from[key], has(change, key) ? change[key] : undefined)]));
}

/** The line for the end of a migration's file. */
export function undoLine(before, after) {
    // In a comment these two end the line, as a newline does; JSON leaves them as they are.
    const text = JSON.stringify(difference(after, before) || {}).replace(/[\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16)}`);
    return `\n${MARK}${text}\n`;
}

/**
 * The snapshot before a migration; null when its file does not say (written
 * before 1.58.0), or when the snapshot is not the one this migration left.
 */
export function snapshotBefore(snapshot, name, source) {
    const line = source.split('\n').find(l => l.startsWith(MARK));
    if (!line || snapshot.latestMigration !== name) return null;
    try {
        const how = JSON.parse(line.slice(MARK.length));
        return changed(snapshot, how.change || has(how, 'value') ? how : undefined);
    } catch {
        return null;
    }
}

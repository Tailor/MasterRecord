/**
 * New rows that point at new rows.
 *
 * A row can be given its parent as an object, on the foreign key
 * (`child.parent_id = parent`) or on the navigation (`child.Parent = parent`).
 * The INSERT needs the parent's key, so a save
 *   1. finds the parents that are not in the database yet and adds them, as if
 *      the caller had (joinNewParents), and
 *   2. writes parents before the rows that point at them (insertWaves);
 * the row then takes each parent's key (parentLinks.js). A changed row can be
 * given a new parent as well: that one is added too, and written before the
 * row's UPDATE.
 *
 * Rows are deleted the other way round: the rows that point at one before it
 * (deleteWaves).
 */
import tools from './Tools.js';
import { changedRelations, isKey, isObject, isSavedRow, isThenable, linkToOwner, parentOf, refuseNonParent, relationsOf } from './parentLinks.js';

const nameOf = (row) => (row.__entity && row.__entity.__tph ? row.__entity.__tph.typeName : row.__entity && row.__entity.__name) || 'row';

/**
 * A row and the rows it carries (hasMany, hasOne, hasManyThrough), which are
 * inserted right after it; and what has to be in the database before them:
 * the parents they point at.
 */
function family(context, root) {
    const rows = new Map();     // row -> its definition
    const parents = [];         // { row, relation, parent }
    const targets = [];         // many-to-many targets that are rows of their own
    // `owner`: the field insertManager gives the key of the row that carries this one, whatever it held.
    const visit = (row, def, owner) => {
        if (rows.has(row)) return;
        rows.set(row, def);
        const relations = relationsOf(def);
        for (const relation of relations.parents) {
            if (relation.field === owner) continue;
            const parent = parentOf(row, relation);
            if (parent) parents.push({ row, def, relation, parent });
        }
        for (const { field, col } of relations.children) {
            const value = tools.dataValue(row, field);
            if (!isObject(value) || isThenable(value)) continue;
            const set = context._dbsetByName(col.implicitJoin ? col.targetTable : col.foreignTable) || context._dbsetByName(field);
            if (!set) continue;                                  // insertManager reports it
            for (const child of col.type === 'hasOne' ? [value] : Object.values(value)) {
                if (!isObject(child)) continue;
                const isOwnRow = (child.__state === 'insert' && child.__ID != null) || isKey(tools.dataValue(child, tools.getPrimaryKeyObject(set.__entity)));
                if (col.implicitJoin && isOwnRow) targets.push(child);
                else if (!isSavedRow(child)) visit(child, set.__entity, col.implicitJoin ? null : linkToOwner(def, set.__entity, col)?.field);
            }
        }
    };
    visit(root, root.__entity, null);
    return { rows, parents, targets };
}

/** The rows that are inserted with a row because it carries them: [row, definition]. */
export function carriedRows(context, root) {
    if (relationsOf(root.__entity).children.length === 0) return [];
    return [...family(context, root).rows].filter(([row]) => row !== root);
}

/** The dbset a parent belongs to: the relation's, or the derived type's when the object is one. */
function parentSet(context, { def, relation, parent }) {
    refuseNonParent(def, relation, parent);
    const set = context._dbsetByName(relation.table) || context._dbsetByName(relation.field);
    if (!set) throw new Error(`masterrecord: entity '${relation.table}' (referenced by ${def.__name}.${relation.field}) is not registered on this context.`);
    const tph = set.__entity.__tph;
    if (!tph) return set;
    const type = parent.__entity && parent.__entity.__tph ? parent.__entity.__tph.typeName : parent.constructor && parent.constructor.name;
    const derived = (context.__derivedEntities || []).find(d => d.__tph.typeName === type && d.__tph.base === tph.base);
    return derived ? context[type] : set;
}

/** Of the parents nobody added but which have a key: those that are rows of the database. */
async function savedAmong(candidates) {
    const saved = new Set();
    const byType = new Map();
    for (const c of candidates) {
        const type = c.set.__entity;
        if (!byType.has(type)) byType.set(type, []);
        byType.get(type).push(c);
    }
    for (const list of byType.values()) {
        const { pk, set } = list[0];
        for (let i = 0; i < list.length; i += 500) {
            const part = list.slice(i, i + 500);
            const rows = await set.asNoTracking().ignoreQueryFilters().where(`r => $$.includes(r.${pk})`, part.map(c => c.key)).toList();
            const keys = new Set(rows.map(r => String(tools.dataValue(r, pk))));
            for (const c of part) if (keys.has(String(c.key))) saved.add(c.parent);
        }
    }
    return saved;
}

/**
 * Add the unsaved parents of the new and the changed rows among `rows`, and
 * theirs, to the context: one row for each object, however many rows point at
 * it. An object with a key that nobody added may be a saved row (insert() and
 * toObject() give plain ones): it is looked up, and only taken as new when it is
 * not there.
 *
 * @param {Function} onAdded - called with each parent that was added
 * @param {Iterable<object>} [inSave] - the rows the save has or had to write: none of them is added again
 */
export async function joinNewParents(context, rows, onAdded, inSave = []) {
    const known = new Set([...inSave, ...rows]);
    let round = rows.filter(r => r.__state === 'insert' || (r.__state === 'modified' && changedRelations(r).length > 0));
    while (round.length > 0) {
        const links = [];
        for (const row of round) {
            if (row.__state === 'modified') {
                for (const relation of changedRelations(row)) {
                    const parent = parentOf(row, relation);
                    if (parent) links.push({ row, def: row.__entity, relation, parent });
                }
                continue;
            }
            const { rows: carried, parents } = family(context, row);
            for (const r of carried.keys()) known.add(r);
            links.push(...parents);
        }
        const found = [];
        for (const link of links) {
            const { parent } = link;
            if (known.has(parent)) continue;
            const set = parentSet(context, link);
            const pk = tools.getPrimaryKeyObject(set.__entity);
            const key = tools.dataValue(parent, pk);
            if (parent.__entity && parent.__state !== 'insert' && isKey(key)) continue;      // saved
            known.add(parent);
            found.push({ parent, set, pk, key });
        }
        const saved = await savedAmong(found.filter(f => !f.parent.__entity && isKey(f.key)));
        round = [];
        for (const { parent, set } of found) {
            if (saved.has(parent)) {
                for (const [name, value] of [['__entity', set.__entity], ['__state', 'track']]) {
                    Object.defineProperty(parent, name, { value, writable: true, enumerable: false, configurable: true });
                }
                continue;
            }
            set.add(parent);
            onAdded(parent);
            round.push(parent);
        }
    }
}

/**
 * The new rows in the order they can be written: each wave points only at rows
 * of earlier waves. The rows of one table stay in one wave, in the order they
 * were added, unless they point at each other. Rows that another one carries
 * (`parent.Child = [child]`) are left out: they are inserted with it. Without
 * new parents it is one wave.
 *
 * @returns {Array<Array<object>>}
 * @throws when new rows point at each other in a circle
 */
export function insertWaves(context, rows) {
    const circle = (path) => new Error(`masterrecord: these new rows need each other's keys, so none can be saved first: ${path.map(nameOf).join(' -> ')}. `
        + 'Save one of them without the link, then set it.');
    const families = new Map(rows.map(row => [row, family(context, row)]));
    const carrier = new Map();
    for (const [root, { rows: carried }] of families) {
        for (const row of carried.keys()) if (row !== root && !carrier.has(row)) carrier.set(row, root);
    }
    const rootOf = (row) => {
        const path = [row];
        while (carrier.has(row)) {
            row = carrier.get(row);
            if (path.includes(row)) throw circle([...path, row]);
            path.push(row);
        }
        return row;
    };

    // What each row, and each table, waits for.
    const waits = new Map();
    const tableWaits = new Map();
    const tableOf = (row) => row.__entity.__name;
    for (const row of rows) {
        const root = rootOf(row);
        if (root !== row) continue;
        const { parents, targets } = families.get(root);
        const before = new Set([...parents.map(p => p.parent), ...targets].map(rootOf).filter(r => r !== root && families.has(r)));
        waits.set(root, before);
        if (before.size === 0) continue;
        if (!tableWaits.has(tableOf(root))) tableWaits.set(tableOf(root), new Set());
        for (const r of before) tableWaits.get(tableOf(root)).add(tableOf(r));
    }
    if (tableWaits.size === 0) return waits.size > 0 ? [[...waits.keys()]] : [];

    // A table that waits for itself is ordered row by row, any other one as a whole.
    const waitsForItself = (table) => {
        const seen = new Set();
        const next = [...(tableWaits.get(table) || [])];
        while (next.length > 0) {
            const t = next.pop();
            if (t === table) return true;
            if (!seen.has(t)) { seen.add(t); next.push(...(tableWaits.get(t) || [])); }
        }
        return false;
    };
    const rowsOf = new Map();
    for (const row of waits.keys()) {
        if (!rowsOf.has(tableOf(row))) rowsOf.set(tableOf(row), []);
        rowsOf.get(tableOf(row)).push(row);
    }
    const groupOf = new Map();
    for (const [table, list] of rowsOf) {
        const split = waitsForItself(table);
        for (const row of list) groupOf.set(row, split ? [row] : list);
    }

    const waveOf = new Map();
    const path = [];
    const place = (group) => {
        if (waveOf.has(group)) return waveOf.get(group);
        if (path.includes(group)) throw circle([...path.slice(path.indexOf(group)), group].map(g => g[0]));
        path.push(group);
        let wave = 0;
        for (const row of group) for (const before of waits.get(row)) wave = Math.max(wave, place(groupOf.get(before)) + 1);
        path.pop();
        waveOf.set(group, wave);
        return wave;
    };
    const waves = [];
    for (const row of waits.keys()) {
        const wave = place(groupOf.get(row));
        (waves[wave] = waves[wave] || []).push(row);
    }
    return waves;
}

/** The table that a relation means by the name it was given: with the context's prefix, and of a derived type its base's. */
export function tableOf(context, name) {
    const names = [name, `${context.tablePrefix || ''}${name}`, tools.capitalizeFirstLetter(String(name))];
    const def = context.__entities.find(d => names.includes(d.__name)) || (context.__derivedEntities || []).find(d => d.__tph.typeName === name);
    return def ? def.__name : name;
}

const graphs = new WeakMap();      // context -> its tables, worked out once

/**
 * Which tables point at which: `children` of a table, and how `deep` it stands below those that point at nothing.
 * Tables that point at each other, directly or through others, stand equally deep.
 */
export function tableGraph(context) {
    const defs = [...context.__entities, ...(context.__derivedEntities || [])];
    const known = graphs.get(context);
    if (known && known.defs.length === defs.length && known.defs.every((def, i) => def === defs[i])) return known;
    const parents = new Map();
    const children = new Map();
    const put = (map, table, other) => { if (!map.has(table)) map.set(table, new Set()); map.get(table).add(other); };
    for (const def of defs) {
        for (const relation of relationsOf(def).parents) {
            const parent = tableOf(context, relation.table);
            put(parents, def.__name, parent);
            put(children, parent, def.__name);
        }
    }
    const reached = new Map();
    const above = (table) => {
        if (!reached.has(table)) {
            const seen = new Set();
            const next = [table];
            while (next.length > 0) for (const parent of parents.get(next.pop()) || []) if (!seen.has(parent)) { seen.add(parent); next.push(parent); }
            reached.set(table, seen);
        }
        return reached.get(table);
    };
    const depths = new Map();
    const deep = (table) => {
        if (!depths.has(table)) {
            const circle = new Set([table, ...[...above(table)].filter(other => above(other).has(table))]);
            const outside = [...circle].flatMap(member => [...(parents.get(member) || [])]).filter(parent => !circle.has(parent));
            const depth = Math.max(0, ...outside.map(parent => 1 + deep(parent)));
            for (const member of circle) depths.set(member, depth);
        }
        return depths.get(table);
    };
    const graph = { defs, children, deep };
    graphs.set(context, graph);
    return graph;
}

/**
 * Rows to delete, in rounds: a row before the one it points at. The other way
 * round the database takes it along, or refuses, and its own DELETE finds no row.
 * Between tables that point at each other the order in which the rows were removed counts.
 */
export function deleteWaves(context, rows) {
    const { deep } = tableGraph(context);
    const keyOf = (row) => `${row.__entity.__name}:${tools.dataValue(row, tools.getPrimaryKeyObject(row.__entity))}`;
    const byKey = new Map(rows.map(row => [keyOf(row), row]));
    const inTable = new Map();      // definition -> its relations to its own table
    // How many of the rows of its own table stand above a row, in a tree of them.
    const above = (row) => {
        const table = row.__entity.__name;
        const seen = new Set();
        if (!inTable.has(row.__entity)) inTable.set(row.__entity, relationsOf(row.__entity).parents.filter(r => tableOf(context, r.table) === table));
        const own = inTable.get(row.__entity);
        for (let at = row; own.length > 0 && at && !seen.has(at);) {
            seen.add(at);
            at = own.map(r => byKey.get(`${table}:${tools.foreignKeyValue(at, r.field)}`)).find(parent => parent && !seen.has(parent));
        }
        return seen.size;
    };
    const waves = new Map();
    for (const row of rows) {
        const place = `${String(deep(row.__entity.__name)).padStart(6, '0')}:${String(above(row)).padStart(6, '0')}`;
        if (!waves.has(place)) waves.set(place, []);
        waves.get(place).push(row);
    }
    return [...waves.keys()].sort().reverse().map(place => waves.get(place));
}

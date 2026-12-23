/**
 * New rows that point at new rows.
 *
 * A row can be given its parent as an object, on the foreign key
 * (`child.parent_id = parent`) or on the navigation (`child.Parent = parent`).
 * The INSERT needs the parent's key, so a save
 *   1. finds the parents that are not in the database yet and adds them, as if
 *      the caller had (joinNewParents), and
 *   2. writes parents before the rows that point at them (insertWaves);
 * insertManager then takes each parent's key (parentOf, setForeignKey).
 */
import tools from './Tools.js';

const isObject = (v) => v !== null && typeof v === 'object';
const isThenable = (v) => isObject(v) && typeof v.then === 'function';

/** Is this a key's value? An unset field of a class instance is its definition method. */
export const isKey = (v) => v !== undefined && v !== null && typeof v !== 'function';

const nameOf = (row) => (row.__entity && row.__entity.__tph ? row.__entity.__tph.typeName : row.__entity && row.__entity.__name) || 'row';

// Entity definition -> its belongsTo fields, and the fields that hold rows saved with it.
const relationsCache = new WeakMap();

function relationsOf(def) {
    let found = relationsCache.get(def);
    if (found) return found;
    found = { parents: [], children: [] };
    for (const field of Object.keys(def)) {
        const col = def[field];
        if (field.startsWith('__') || !isObject(col)) continue;
        if (col.relationshipType === 'belongsTo') {
            const column = col.foreignKey || col.name || field;
            // `declared`: the model has the foreign key as a column of its own too, which is written by itself.
            found.parents.push({ field, column, table: col.foreignTable, declared: column !== field && isObject(def[column]) });
        } else if (col.type === 'hasMany' || col.type === 'hasOne' || col.type === 'hasManyThrough') found.children.push({ field, col });
    }
    relationsCache.set(def, found);
    return found;
}

/** The belongsTo fields of an entity: `{ field, column, table, declared }` (`Parent`, `parent_id`, `Parent`, false). */
export function parentRelations(def) {
    return relationsOf(def).parents;
}

// Row -> foreign-key column -> the parent object that was assigned there, and the key put in its place.
const takenKeys = new WeakMap();

/**
 * The parent OBJECT a row points at, or null. The navigation goes before the
 * foreign key, as in tools.foreignKeyValue(). A foreign key that took a
 * parent's key in a save that was rolled back still means that parent.
 */
export function parentOf(row, { field, column }) {
    const nav = tools.dataValue(row, field);
    if (nav !== undefined && typeof nav !== 'function' && !isThenable(nav)) return isObject(nav) ? nav : null;
    const fk = tools.dataValue(row, column);
    if (isObject(fk)) return fk;
    if (fk === undefined) return isThenable(nav) ? nav : null;
    const taken = takenKeys.get(row)?.get(column);
    return taken && taken.key === fk && taken.parent.__state === 'insert' ? taken.parent : null;
}

/**
 * Put a key on the row's foreign key, without marking the row changed.
 * `parent`: the object it is the key of, when the row points at one.
 */
export function setForeignKey(row, { column, declared }, key, parent = null) {
    const tookObject = parent !== null && tools.dataValue(row, column) === parent;
    if (declared && !tookObject) return;            // written by itself: the key must not be there twice
    if (tools.hasAccessor(row, column)) {
        tools.setSlot(row, '_' + column, key);
        return;
    }
    if (tookObject) {
        if (!takenKeys.has(row)) takenKeys.set(row, new Map());
        takenKeys.get(row).set(column, { parent, key });
    }
    row[column] = key;
}

/** The row is saved: its foreign keys mean the keys they hold. */
export function forgetParents(row) {
    takenKeys.delete(row);
}

/**
 * A row and the rows it carries (hasMany, hasOne, hasManyThrough), which are
 * inserted right after it; and what has to be in the database before them:
 * the parents they point at.
 */
function family(context, root) {
    const rows = new Set();
    const parents = [];         // { row, relation, parent }
    const targets = [];         // many-to-many targets that are rows of their own
    // `owner`: the field insertManager gives the key of the row that carries this one, whatever it held.
    const visit = (row, def, owner) => {
        if (rows.has(row)) return;
        rows.add(row);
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
                const isOwnRow = child.__state === 'insert' || isKey(tools.dataValue(child, tools.getPrimaryKeyObject(set.__entity)));
                if (col.implicitJoin && isOwnRow) targets.push(child);
                else visit(child, set.__entity, col.implicitJoin ? null : def.__name);
            }
        }
    };
    visit(root, root.__entity, null);
    return { rows, parents, targets };
}

/** The dbset a parent belongs to: the relation's, or the derived type's when the object is one. */
function parentSet(context, { def, relation, parent }) {
    const where = `${def.__name}.${relation.field}`;
    if (isThenable(parent)) throw new Error(`masterrecord: ${where} contains a Promise. Did you forget to await an async call?`);
    if (Array.isArray(parent) || ArrayBuffer.isView(parent) || parent instanceof Date) {
        throw new Error(`masterrecord: ${where} must be a ${relation.table} or its key, not ${Array.isArray(parent) ? 'an Array' : `a ${parent.constructor.name}`}.`);
    }
    const set = context._dbsetByName(relation.table) || context._dbsetByName(relation.field);
    if (!set) throw new Error(`masterrecord: entity '${relation.table}' (referenced by ${where}) is not registered on this context.`);
    const tph = set.__entity.__tph;
    if (!tph) return set;
    const type = parent.__entity && parent.__entity.__tph ? parent.__entity.__tph.typeName : parent.constructor && parent.constructor.name;
    const derived = (context.__derivedEntities || []).find(d => d.__tph.typeName === type && d.__tph.base === tph.base);
    return derived ? context[type] : set;
}

/** Of the parents nobody added but which have a key: those that are rows of the database. */
async function savedAmong(candidates) {
    const saved = new Set();
    const byTable = new Map();
    for (const c of candidates) {
        const table = c.set.__entity.__name;
        if (!byTable.has(table)) byTable.set(table, []);
        byTable.get(table).push(c);
    }
    for (const list of byTable.values()) {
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
 * Add the unsaved parents of the new rows among `rows`, and theirs, to the
 * context: one row for each object, however many rows point at it. An object
 * with a key that nobody added may be a saved row (insert() and toObject() give
 * plain ones): it is looked up, and only taken as new when it is not there.
 *
 * @returns {Promise<Array<object>>} the parents that were added
 */
export async function joinNewParents(context, rows) {
    const joined = [];
    const known = new Set(rows);
    let round = rows.filter(r => r.__state === 'insert');
    while (round.length > 0) {
        const links = [];
        for (const row of round) {
            const { rows: carried, parents } = family(context, row);
            for (const r of carried) known.add(r);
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
            round.push(parent);
        }
        joined.push(...round);
    }
    return joined;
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
        for (const row of carried) if (row !== root && !carrier.has(row)) carrier.set(row, root);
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

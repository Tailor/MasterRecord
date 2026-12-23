/**
 * What a row points at: its belongsTo relations.
 *
 * A row can be given a parent as an object or as a key, on the foreign key
 * (`child.parent_id =`) or on the navigation (`child.Parent =`), and a parent
 * can carry its children (`parent.Kids = [child]`). Everything that has to know
 * which parent, which key and which column asks here.
 */
import tools from './Tools.js';

export const isObject = (v) => v !== null && typeof v === 'object';
export const isThenable = (v) => isObject(v) && typeof v.then === 'function';

/** Is this a key's value? An unset field of a class instance is its definition method. */
export const isKey = (v) => v !== undefined && v !== null && typeof v !== 'function';

const isGiven = (v) => v !== undefined && typeof v !== 'function' && !isThenable(v);

// Entity definition -> its belongsTo fields, and the fields that hold rows saved with it.
const relationsCache = new WeakMap();

export function relationsOf(def) {
    let found = relationsCache.get(def);
    if (found) return found;
    found = { parents: [], children: [] };
    for (const field of Object.keys(def)) {
        const col = def[field];
        if (field.startsWith('__') || !isObject(col)) continue;
        if (col.relationshipType === 'belongsTo') {
            const column = col.foreignKey || col.name || field;
            // `declared`: the model has the foreign key as a column of its own too, and that column is what is written.
            found.parents.push({ field, column, table: col.foreignTable, declared: tools.isDeclaredForeignKey(def, field) });
        } else if (col.type === 'hasMany' || col.type === 'hasOne' || col.type === 'hasManyThrough') found.children.push({ field, col });
    }
    relationsCache.set(def, found);
    return found;
}

/** The belongsTo relations of an entity: { field, column, table, declared }. */
export function parentRelations(def) {
    return relationsOf(def).parents;
}

/** The relation a foreign-key column belongs to, or null. */
export function relationOfColumn(def, column) {
    return relationsOf(def).parents.find(r => r.column === column) || null;
}

/**
 * Which field of a child row holds the key of the row that lists it: { field, column }.
 * The one the list names (`db.hasMany('Message', 'receiver_id')`), else the
 * first belongsTo to the owner's table; null when the child has neither.
 */
export function linkToOwner(ownerDef, childDef, list) {
    const { parents } = relationsOf(childDef);
    const tph = ownerDef.__tph;
    const toOwner = parents.filter(r => r.table === ownerDef.__name || (tph && (r.table === tph.typeName || r.table === tph.base)));
    const named = toOwner.find(r => r.column === list.foreignKey);
    if (named) return named;
    if (isObject(childDef[list.foreignKey]) && !childDef[list.foreignKey].relationshipType) return { field: list.foreignKey, column: list.foreignKey };
    // (a table prefix is part of ownerDef.__name, not of the name belongsTo() was given)
    return toOwner[0] || parents.find(r => r.column === list.foreignKey) || null;
}

/** A row that a query gave or a save wrote: it is in the database, and is changed there, not inserted. */
export function isSavedRow(row) {
    return row.__state === 'track' || row.__state === 'modified';
}

// Row -> foreign-key column -> the parent object that was assigned there, and the key put in its place.
const takenKeys = new WeakMap();

/**
 * The parent OBJECT a row points at, or null. The navigation goes before the
 * foreign key, as in tools.foreignKeyValue(). A foreign key that took a
 * parent's key in a save that was rolled back still means that parent.
 */
export function parentOf(row, { field, column, declared }) {
    const nav = tools.dataValue(row, field);
    if (isGiven(nav)) {
        if (isObject(nav)) return nav;
        if (field !== column) return null;
    }
    const fk = tools.dataValue(row, column);
    if (isObject(fk)) return declared && ArrayBuffer.isView(fk) ? null : fk;       // bytes are a binary key
    if (fk === undefined) return isThenable(nav) ? nav : null;
    const taken = takenKeys.get(row)?.get(column);
    return taken && taken.key === fk && taken.parent.__state === 'insert' ? taken.parent : null;
}

/** Refuse what is neither a parent nor its key. */
export function refuseNonParent(def, relation, value) {
    const where = `${def.__name}.${relation.field}`;
    if (isThenable(value)) throw new Error(`masterrecord: ${where} contains a Promise. Did you forget to await an async call?`);
    if (Array.isArray(value) || ArrayBuffer.isView(value) || value instanceof Date) {
        throw new Error(`masterrecord: ${where} must be a ${relation.table} or its key, not ${Array.isArray(value) ? 'an Array' : `a ${value.constructor.name}`}.`);
    }
}

/**
 * Put a key on the row's foreign key, without marking the row changed.
 * `parent`: the object it is the key of, when the row points at one.
 */
export function setForeignKey(row, { column }, key, parent = null) {
    if (parent !== null && tools.dataValue(row, column) === parent) {
        if (!takenKeys.has(row)) takenKeys.set(row, new Map());
        takenKeys.get(row).set(column, { parent, key });
    }
    if (tools.hasAccessor(row, column)) tools.setSlot(row, '_' + column, key);
    else row[column] = key;
}

/** The row is saved: its foreign keys mean the keys they hold. */
export function forgetParents(row) {
    takenKeys.delete(row);
}

/**
 * The key a row is about to be written with for one relation, put on its
 * foreign key too. undefined: the navigation says nothing, the foreign key's own
 * value counts; null: it was set to null, and the foreign key is left alone. The
 * save has written the parents before this row (insertOrder.js), so a parent
 * without a key is refused, never stored as NULL.
 */
export function takeParentKey(row, relation, parentDefinition = null) {
    const parent = parentOf(row, relation);
    if (!parent) {
        // A key on the navigation (`child.Parent = 5`, or from the parent that carries this row)
        // is what is stored, so the foreign key reads it too.
        const key = tools.dataValue(row, relation.field);
        if (!isGiven(key)) return undefined;
        if (key !== null) setForeignKey(row, relation, key);
        return key;
    }
    const def = parent.__entity || (parentDefinition && parentDefinition());
    const key = def ? tools.dataValue(parent, tools.getPrimaryKeyObject(def)) : undefined;
    if (!isKey(key)) {
        throw new Error(`masterrecord: ${row.__entity.__name}.${relation.field} is a ${relation.table} without a key: it is not saved yet. Save it first or pass its key.`);
    }
    setForeignKey(row, relation, key, parent);
    return key;
}

/** The relations of a changed row that were given another parent since it was loaded or saved. */
export function changedRelations(row) {
    const changed = row.__dirtyFields;
    if (!changed || changed.length === 0) return [];
    return parentRelations(row.__entity).filter(r => changed.includes(r.field));
}

/**
 * A changed row takes the keys of the parents it was given.
 * @returns {string[]} the fields its UPDATE writes, each column once
 */
export function fieldsToWrite(row) {
    const fields = new Set(row.__dirtyFields || []);
    for (const relation of changedRelations(row)) {
        const key = takeParentKey(row, relation);
        if (!relation.declared) continue;
        fields.delete(relation.field);
        fields.add(relation.column);
        const { set } = row.__entity[relation.column];
        if (key !== undefined && (key === null || typeof set === 'function')) setForeignKey(row, relation, typeof set === 'function' ? set(key) : key);
    }
    return [...fields];
}

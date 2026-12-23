import tools from '../Tools.js';

const RELATIONS = new Set(['hasMany', 'hasOne', 'hasManyThrough']);

function isRelation(fieldDef) {
    return Boolean(fieldDef) && (RELATIONS.has(fieldDef.type) || fieldDef.relationshipType === 'belongsTo');
}

/**
 * A relation's value when it is there, else undefined. It reads the slot, never
 * the relation itself: that would send a query whose answer nobody waits for.
 */
function loadedRelation(row, field) {
    let value = tools.getSlot(row, '_' + field);
    if (value === undefined) {
        const own = Object.getOwnPropertyDescriptor(row, field);
        value = own && 'value' in own ? own.value : undefined;
    }
    return value && typeof value.then === 'function' ? undefined : value;
}

/**
 * `row.toObject()`: the row's columns, and its related rows as far as they are
 * loaded, as a plain object.
 *
 * @this {object} the row
 * @param {{ includeRelationships?: boolean, depth?: number }} [options]
 */
export function toObject(options = {}) {
    const includeRelationships = options.includeRelationships !== false;
    const depth = options.depth ?? 1;
    const visited = options._visited || new WeakSet();
    // Two rows that refer to each other: stop at the one already seen.
    if (visited.has(this)) return { __circular: true, __entityName: this.__name, id: this[this.__primaryKey] };
    visited.add(this);

    const plain = {};
    for (const field in this.__entity) {
        if (field.startsWith('__') || isRelation(this.__entity[field])) continue;
        try { plain[field] = this[field]; } catch (_e) { /* a getter of the class that throws: left out */ }
    }
    if (!includeRelationships || depth <= 0) return plain;

    const nested = { depth: depth - 1, _visited: visited };
    const plainOf = (row) => (typeof row?.toObject === 'function' ? row.toObject(nested) : row);
    for (const field in this.__entity) {
        if (field.startsWith('__') || !isRelation(this.__entity[field])) continue;
        const value = loadedRelation(this, field);
        if (Array.isArray(value)) plain[field] = value.map(plainOf);
        else if (typeof value?.toObject === 'function') plain[field] = plainOf(value);
    }
    return plain;
}

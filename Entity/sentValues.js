// What the INSERT of a new row sent.
//
// The row can be edited while its INSERT runs, and until the save that holds it
// is committed. An edit of a loaded row raises its version; a row that is not
// saved yet has no version to go by: one from add() has plain properties, and
// new() writes to it as it is filled in. So the save keeps what it sent and,
// when it ends, compares the row with that: what differs is still to be written.

import tools from '../Tools.js';
import { isKey, isObject, parentRelations } from '../parentLinks.js';

const sent = new WeakMap();      // row -> Map(field -> value)
const fieldsOf = new WeakMap();  // entity definition -> what is compared

function comparedFields(def) {
    let fields = fieldsOf.get(def);
    if (fields) return fields;
    const relations = parentRelations(def);
    fields = [];
    for (const field of Object.keys(def)) {
        const f = def[field];
        if (field.startsWith('__') || !f || typeof f !== 'object' || f.lifecycle === true || f.virtual === true || f.computedSql || f.primary === true) continue;
        if (f.type === 'hasOne' || f.type === 'hasMany' || f.type === 'hasManyThrough') continue;
        const relation = relations.find(r => r.field === field) || null;
        if (relation && relation.declared) continue;             // its foreign key is a column of the class too, and is written by that
        fields.push({ field, column: relation ? relation.column : field, relation });
    }
    fieldsOf.set(def, fields);
    return fields;
}

/** The value of a field as it is stored: what db.set() made of it, and a parent as its key. */
function read(row, { field, relation }) {
    if (relation) {
        const parent = tools.dataValue(row, field);
        if (isObject(parent) && parent.__entity) {
            const key = tools.dataValue(parent, tools.getPrimaryKeyObject(parent.__entity));
            return isKey(key) ? key : parent;                    // a parent without a key is one that is not saved yet
        }
        return tools.foreignKeyValue(row, field) ?? null;
    }
    const value = tools.dataValue(row, field);
    return value === undefined || typeof value === 'function' ? null : value;   // an unset field of a class instance is its definition method
}

const isPlain = (value) => value !== null && typeof value === 'object' && !(value instanceof Date) && !ArrayBuffer.isView(value) && !value.__entity;
const text = (value) => { try { return JSON.stringify(value); } catch { return undefined; } };

/** A copy that a later change inside the value does not reach. */
function copy(value) {
    if (value instanceof Date) return new Date(value.getTime());
    return isPlain(value) ? text(value) : value;
}

function same(before, now) {
    if (now instanceof Date && before instanceof Date) return Object.is(before.getTime(), now.getTime());
    return Object.is(before, isPlain(now) ? text(now) : now);
}

/** The row is written now, with these values. */
export function noteSent(row) {
    sent.set(row, new Map(comparedFields(row.__entity).map(f => [f.field, copy(read(row, f))])));
}

/** The database gave this field its value after the INSERT: that is no edit. */
export function noteGiven(row, field) {
    const values = sent.get(row);
    const compared = values && comparedFields(row.__entity).find(f => f.field === field);
    if (compared) values.set(field, copy(read(row, compared)));
}

/**
 * The fields that differ from what the INSERT sent, or null for a row that
 * this save did not insert.
 * @returns {Array<{field: string, column: string, relation: object|null, value: *}>|null} with the value that was sent
 */
export function editsSinceSent(row) {
    const values = sent.get(row);
    if (!values) return null;
    return comparedFields(row.__entity)
        .filter(f => !same(values.get(f.field), read(row, f)))
        .map(f => ({ ...f, value: values.get(f.field) }));
}

/** The save is over. */
export function forgetSent(row) { sent.delete(row); }

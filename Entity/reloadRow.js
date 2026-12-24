import tools from '../Tools.js';
import { parentRelations } from '../parentLinks.js';

/**
 * `row.reload()`: every column as the database has it now, the foreign keys too;
 * unsaved changes are gone. The query filters are left out, as in
 * entry(row).getDatabaseValues(): it is this row, also after it was marked as deleted.
 */
export async function reload() {
    if (!this.__context) {
        throw new Error('Cannot reload: entity is not attached to a context');
    }

    // All columns of a composite key (EF HasKey(a, b))
    const def = this.__entity;
    const keys = tools.primaryKeys(def);
    const keyValues = keys.map(k => this[k]);
    if (!keys.length || keyValues.some(v => v === undefined || v === null || v === '')) {
        throw new Error('Cannot reload: entity has no primary key value');
    }

    // No tracking: reading the values for THIS instance must not release it
    // or track a second copy.
    const fresh = await this.__context[this.__name].ignoreQueryFilters().asNoTracking().findById(...keyValues);
    if (!fresh) {
        throw new Error(`Cannot reload: ${this.__name} with ${keys.map((k, i) => `${k}=${keyValues[i]}`).join(', ')} not found`);
    }

    for (const field in def) {
        const column = def[field];
        if (field.startsWith('__') || column?.type === 'hasMany' || column?.type === 'hasOne' || column?.type === 'hasManyThrough' || column?.relationshipType === 'belongsTo') continue;
        tools.setSlot(this, '_' + field, tools.getSlot(fresh, '_' + field));
    }
    for (const { field, column } of parentRelations(def)) {
        const key = tools.foreignKeyValue(fresh, field) ?? null;
        const given = tools.dataValue(this, field);
        // A parent that was loaded stays when it is still the row's parent.
        if (given && typeof given === 'object' && given.__entity && tools.foreignKeyValue(this, field) === key) continue;
        tools.deleteSlot(this, '__loading_' + field);
        if (field !== column) tools.setSlot(this, '_' + column, key);
        // On a row from new() the navigation shows the key; on a queried one it loads the parent.
        if (field === column || Object.prototype.propertyIsEnumerable.call(this, field)) tools.setSlot(this, '_' + field, key);
        else tools.deleteSlot(this, '_' + field);
    }

    this.__dirtyFields = [];
    this.__state = 'track';
    // Reload resets ORIGINAL values to the database state (EF's Reload()), so a
    // later concurrency check compares against what is now in the row — this is
    // what makes "reload and retry" work.
    if (typeof this.__context._refreshOriginalValues === 'function') {
        this.__context._refreshOriginalValues(this);
    }
    return this;
}

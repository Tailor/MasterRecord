// version 1.0.0 - FAANG-Level Refactored
import tools from './Tools.js';
import { linkToOwner } from './parentLinks.js';

// Constants for relationship types
const RELATIONSHIP_TYPES = {
    HAS_ONE: 'hasOne',
    HAS_MANY: 'hasMany',
    HAS_MANY_THROUGH: 'hasManyThrough'
};

/**
 * Manages cascade deletion of entities and their relationships
 * @class DeleteManager
 */
class DeleteManager {
    /** @param {Set<object>} [deleted] - the rows this save has deleted already: none is deleted twice */
    constructor(sqlEngine, entities, deleted = new Set()) {
        if (!sqlEngine) {
            throw new Error('DeleteManager requires a valid SQL engine');
        }
        this._SQLEngine = sqlEngine;
        this._allEntities = entities || [];
        this._deleted = deleted;
    }

    /**
     * Initialize deletion for an entity or array of entities
     * @param {Object|Array} currentModel - Entity or entities to delete
     * @throws {Error} If deletion fails
     */
    async init(currentModel) {
        // Input validation
        if (!currentModel) {
            throw new Error('DeleteManager.init() requires a valid model');
        }

        try {
            await this.cascadeDelete(currentModel);
        } catch (error) {
            // A concurrency conflict is a first-class, catchable outcome —
            // surface it unwrapped so callers can `instanceof ConcurrencyError`.
            if (error && error.name === 'ConcurrencyError') throw error;
            // Add context to other errors
            const entityName = currentModel.__entity?.__name || 'unknown';
            throw new Error(`Failed to delete ${entityName}: ${error.message}`, { cause: error });
        }
    }

    /**
     * Recursively cascade delete an entity and its relationships
     * @param {Object|Array} currentModel - Entity or entities to delete
     * @throws {Error} If cascade deletion fails
     */
    async cascadeDelete(currentModel) {
        if (!currentModel) {
            return; // Nothing to delete
        }

        if (!Array.isArray(currentModel)) {
            await this._deleteSingleEntity(currentModel);
        } else {
            await this._deleteMultipleEntities(currentModel);
        }
    }

    /**
     * Delete a single entity with cascade
     * @private
     * @param {Object} entity - Entity to delete
     */
    async _deleteSingleEntity(entity) {
        // Validate entity structure
        if (!entity.__entity) {
            throw new Error('Entity missing __entity metadata');
        }
        if (this._deleted.has(entity)) return;

        await this._deleteLoadedChildren(entity);

        // Delete the entity itself after cascading. Carry the entity's
        // concurrency tokens (original values) into the DELETE's WHERE and
        // assert one row was affected — a concurrently modified/deleted row
        // matches 0 rows and must surface as ConcurrencyError, not silent
        // success (EF throws DbUpdateConcurrencyException on delete too).
        const ctx = entity.__context;
        if (ctx && typeof ctx._concurrencyClause === 'function') {
            // (+ the remaining columns of a composite key — EF HasKey(a, b))
            const clause = [
                ...ctx._concurrencyClause(entity),
                ...(typeof ctx._compositeKeyClause === 'function' ? ctx._compositeKeyClause(entity) : []),
            ];
            if (clause.length) {
                Object.defineProperty(entity, '__concurrency', {
                    value: clause, enumerable: false, writable: true, configurable: true,
                });
            }
        }
        const result = await this._SQLEngine.delete(entity);
        if (ctx && typeof ctx._assertAffected === 'function') {
            ctx._assertAffected(result, entity, 'delete');
        }
        this._deleted.add(entity);
        this._releaseKeptChildren(entity);
    }

    /**
     * Delete multiple entities with cascade
     * @private
     * @param {Array} entities - Array of entities to delete
     */
    async _deleteMultipleEntities(entities) {
        if (entities.length === 0) {
            return; // Nothing to delete
        }

        // Process each entity
        for (let i = 0; i < entities.length; i++) {
            const entity = entities[i];

            if (!entity) {
                console.warn(`DeleteManager: Skipping null entity at index ${i}`);
                continue;
            }

            if (!entity.__entity) {
                throw new Error(`Entity at index ${i} missing __entity metadata`);
            }

            await this._deleteLoadedChildren(entity);

            // Delete the entity
            await this._SQLEngine.delete(entity);
            this._releaseKeptChildren(entity);
        }
    }

    /**
     * Delete the children that were loaded with a row. The others are the
     * database's: its foreign keys say what becomes of them. The same goes for
     * the children of a relation with stopCascadeOnDelete().
     *
     * manyToMany() and hasManyThrough() hold the rows this one is linked to, and
     * those are not its children: only the links are, and the database takes them.
     * @private
     */
    async _deleteLoadedChildren(entity) {
        for (const property of Object.keys(entity.__entity)) {
            const relation = entity.__entity[property];
            if (!this._isRelationshipType(relation.type) || relation.cascadeOnDelete === false) continue;
            for (const item of this._loadedChildren(entity, property)) {
                const isChild = relation.type === RELATIONSHIP_TYPES.HAS_MANY_THROUGH ? this._isLink(entity, property, item) : !this._hasOtherParent(entity, relation, item);
                if (isChild) await this.cascadeDelete(item);
            }
        }
    }

    /**
     * Was this child given to another parent, or to none, since it was loaded?
     * Then it is that parent's, and stays.
     * @private
     */
    _hasOtherParent(entity, relation, child) {
        const link = linkToOwner(entity.__entity, child.__entity, relation);
        const key = link ? tools.foreignKeyValue(child, link.field) : undefined;
        return key !== undefined && String(key) !== String(tools.dataValue(entity, tools.getPrimaryKeyObject(entity.__entity)));
    }

    /**
     * Is this a row of the join entity? A hasManyThrough() that was saved with
     * its join rows (`team.people = [{ person_id: 1 }]`) still holds those.
     * @private
     */
    _isLink(entity, property, item) {
        const relation = entity.__entity[property];
        if (relation.implicitJoin) return false;
        const table = relation.foreignTable || property;
        return item.__entity.__name === table || item.__entity.__name === (entity.__context?.tablePrefix || '') + table;
    }

    /**
     * The tracked rows of a relation that was loaded. Read from the backing
     * field: a lazy-loading getter can answer with a Promise.
     * @private
     */
    _loadedChildren(entity, property) {
        const related = tools.getSlot(entity, '_' + property);
        return (Array.isArray(related) ? related : [related]).filter(item => item && item.__entity);
    }

    /**
     * The database emptied the foreign key of the children that stay
     * (stopCascadeOnDelete(), nullable key). So do the loaded ones here.
     * @private
     */
    _releaseKeptChildren(entity) {
        for (const property of Object.keys(entity.__entity)) {
            const relation = entity.__entity[property];
            if (relation.cascadeOnDelete !== false || (relation.type !== RELATIONSHIP_TYPES.HAS_MANY && relation.type !== RELATIONSHIP_TYPES.HAS_ONE)) continue;
            for (const child of this._loadedChildren(entity, property)) {
                const link = linkToOwner(entity.__entity, child.__entity, relation);
                const key = tools.dataValue(entity, tools.getPrimaryKeyObject(entity.__entity));
                if (!link || String(tools.dataValue(child, link.column)) !== String(key)) continue;   // it has another parent by now
                tools.setSlot(child, '_' + link.column, null);
                tools.deleteSlot(child, '_' + link.field);
                if (link.field === link.column) tools.setSlot(child, '_' + link.field, null);
                if (child.__originalValues) child.__originalValues[link.column] = null;
            }
        }
    }

    /**
     * Check if a property type is a relationship that requires cascade deletion
     * @private
     * @param {string} type - Property type
     * @returns {boolean} True if relationship type
     */
    _isRelationshipType(type) {
        return type === RELATIONSHIP_TYPES.HAS_ONE ||
               type === RELATIONSHIP_TYPES.HAS_MANY ||
               type === RELATIONSHIP_TYPES.HAS_MANY_THROUGH;
    }
}

export default DeleteManager;
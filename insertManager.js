// version 1.0.0 - FAANG-level refactor
import tools from './Tools.js';
import queryScript from './QueryLanguage/queryScript.js';
import FieldTransformer from './Entity/fieldTransformer.js';
import { isKey, isSavedRow, linkToOwner, parentRelations, takeParentKey } from './parentLinks.js';
import { noteGiven, noteSent } from './Entity/sentValues.js';

// Constants
const TIMESTAMP_FIELDS = {
    CREATED_AT: 'created_at',
    UPDATED_AT: 'updated_at'
};

const RELATIONSHIP_TYPES = {
    HAS_MANY: 'hasMany',
    HAS_MANY_THROUGH: 'hasManyThrough',
    BELONGS_TO: 'belongsTo',
    HAS_ONE: 'hasOne'
};

const MIN_OBJECT_KEYS = 0;

// Custom Error Classes
class InsertManagerError extends Error {
    constructor(message, context = {}) {
        super(message);
        this.name = 'InsertManagerError';
        this.context = context;
        Error.captureStackTrace(this, this.constructor);
    }
}

class RelationshipError extends InsertManagerError {
    constructor(message, relationshipName, context = {}) {
        super(message, { ...context, relationshipName });
        this.name = 'RelationshipError';
    }
}

const generated = new WeakMap();     // entity definition -> its columns that the database may fill in

/** The columns with a value the database works out: computed ones, and those with a default. */
function generatedColumns(def) {
    if (!generated.has(def)) {
        const given = (v) => v !== undefined && v !== null;
        generated.set(def, Object.keys(def).filter(k => !k.startsWith('__') && def[k] && typeof def[k] === 'object'
            && (def[k].computedSql || given(def[k].defaultSql) || given(def[k].default))));
    }
    return generated.get(def);
}

/**
 * Insert Manager - Handles entity insertion with relationship processing
 *
 * Manages INSERT operations for tracked entities including:
 * - Relationship hydration (hasMany, hasManyThrough, belongsTo, hasOne)
 * - Validation of required fields
 * - Error aggregation and reporting
 * - Automatic timestamp management
 *
 * @class InsertManager
 * @example
 * const manager = new InsertManager(sqlEngine, errorModel, allEntities);
 * manager.init(trackedEntity);
 */
class InsertManager {
    /**
     * Creates an insert manager instance
     *
     * @param {object} sqlEngine - Database engine instance (SQLite/MySQL/Postgres)
     * @param {object} errorModel - Validation error collector
     * @param {Array<object>} allEntities - All registered entity definitions
     */
    constructor(sqlEngine, errorModel, allEntities, onLinked = null, undo = []) {
        this._onLinked = onLinked;      // called with each saved row that got a new row as its parent
        this._undo = undo;              // gets what takes back the changes on the rows here, for a save that fails
        this._SQLEngine = sqlEngine;
        this._errorModel = errorModel;
        this._allEntities = allEntities;
        this.__queryObject = new queryScript();
    }

    /**
     * Initialize insert operation for a tracked entity
     *
     * @param {object} currentModel - Tracked entity to insert
     * @throws {InsertManagerError} If validation fails
     */
    async init(currentModel) {
        await this.runQueries(currentModel);
    }

    /**
     * Execute insert queries with relationship processing
     *
     * @param {object} currentModel - Tracked entity to insert
     * @throws {InsertManagerError} If validation fails or relationships are invalid
     */
    async runQueries(currentModel) {
        const modelEntity = currentModel.__entity;

        // Build the clean, normalized insert model (applies .set setters, defaults,
        // auto timestamps and resolves belongsTo FKs). Throws if validation fails.
        const cleanCurrentModel = await this.prepareInsertModel(currentModel);

        const SQL = await this._SQLEngine.insert(cleanCurrentModel);
        const primaryKey = tools.getPrimaryKeyObject(currentModel.__entity);

        // use returned insert id directly; avoid redundant post-insert SELECT
        if (primaryKey && currentModel.__entity[primaryKey].auto === true) {
            this.takeGeneratedKey(currentModel, primaryKey, SQL.id);
        }

        // Database-generated values — computed columns (EF HasComputedColumnSql)
        // and defaults the entity left unset (HasDefaultValue / HasDefaultValueSql)
        // — are read back so the in-memory entity reflects the stored row (EF
        // fetches generated values after SaveChanges). Without this a later
        // "mark everything modified" update would write NULL over a DB default.
        await this.readBackGenerated([currentModel]);

        const proto = Object.getPrototypeOf(currentModel);
        const props = Object.getOwnPropertyNames(proto);
        const cleanPropList = tools.returnEntityList(props, modelEntity);
        const modelKeys = Object.keys(currentModel);
        const mergedArray = [...new Set(modelKeys.concat(cleanPropList))];

        // loop through model properties
        for (const property of mergedArray) {
            const propertyModel = currentModel[property];
            const entityProperty = modelEntity[property] ? modelEntity[property] : {};

            if (entityProperty.type === RELATIONSHIP_TYPES.HAS_ONE) {
                await this._processHasOneRelationship(propertyModel, entityProperty, property, currentModel, SQL);
            }

            if (entityProperty.type === RELATIONSHIP_TYPES.HAS_MANY) {
                await this._processArrayRelationship(propertyModel, entityProperty, property, currentModel, SQL, RELATIONSHIP_TYPES.HAS_MANY);
            }

            if (entityProperty.type === RELATIONSHIP_TYPES.HAS_MANY_THROUGH) {
                await this._processArrayRelationship(propertyModel, entityProperty, property, currentModel, SQL, RELATIONSHIP_TYPES.HAS_MANY_THROUGH);
            }
        }
    }

    /**
     * The row gets the key the database gave it. When the save fails there is no
     * such row, and the next one to be inserted may get that key: it is taken off again.
     */
    takeGeneratedKey(row, primaryKey, key) {
        const given = isKey(tools.dataValue(row, primaryKey));
        row[primaryKey] = key;
        if (given) return;
        this._undo.push(() => {
            if (tools.hasAccessor(row, primaryKey)) tools.deleteSlot(row, '_' + primaryKey);
            else delete row[primaryKey];
        });
    }

    /**
     * Prepare a tracked entity for an INSERT *without* executing it.
     *
     * Resets validation state, builds a clean (prototype-free) model, runs the
     * full normalization the single-insert path depends on — legacy .set()
     * setters, default values, auto timestamps — and takes the keys of the parents
     * it points at. Returns the clean model ready to hand to the engine.
     *
     * Shared by {@link runQueries} (single insert) and the context batch-insert
     * path so both produce byte-for-byte identical column values. Before this was
     * extracted, the batch path bypassed this entirely: a label that a .set() maps
     * to an int reached an INTEGER column as a raw string, the whole batch threw,
     * and it silently fell back to slow per-row inserts.
     *
     * @param {object} currentModel - Tracked entity to insert
     * @returns {Promise<object>} Clean, normalized model for the engine
     * @throws {InsertManagerError} If the entity fails validation
     */
    async prepareInsertModel(currentModel) {
        // Reset validation state for this operation to avoid stale errors
        if (this._errorModel) {
            this._errorModel.isValid = true;
            this._errorModel.errors = [];
        }

        const parentKeys = this._takeParentKeys(currentModel);
        const cleanCurrentModel = Object.assign(tools.clearAllProto(currentModel), parentKeys);
        this.validateEntity(cleanCurrentModel, currentModel, currentModel.__entity);

        if (!this._errorModel.isValid) {
            const messages = this._errorModel.errors;
            const combinedError = messages.join('; and ');
            throw new InsertManagerError(combinedError, {
                errors: messages,
                entity: currentModel.__entity ? currentModel.__entity.__name : 'unknown'
            });
        }

        noteSent(currentModel);     // an edit from here on is not in this INSERT
        return cleanCurrentModel;
    }

    /**
     * After INSERT, load database-generated (computed) column values onto the
     * rows: one query for the rows of an entity. Engine-agnostic: goes through
     * the context's query builder. A row that a query filter hides is read too.
     * @param {Array<object>} rows - Rows that were inserted, of any entities
     * @param {(row: object, column: string, value: *) => void} [putComputed] - Gives a row its value. After an UPDATE,
     *   when only the computed columns have another one
     */
    async readBackGenerated(rows, putComputed) {
        const isUnset = (v) => v === undefined || v === null || typeof v === 'function';
        const byEntity = new Map();
        for (const row of rows) {
            const def = row.__entity;
            const columns = generatedColumns(def).filter(k => def[k].computedSql || (!putComputed && isUnset(tools.dataValue(row, k))));
            const keys = tools.primaryKeys(def).map(k => tools.keyValue(row, k));
            const dbset = row.__context && def.__name ? row.__context[def.__name] : null;
            if (columns.length === 0 || keys.length === 0 || keys.some(isUnset) || !dbset || typeof dbset.asNoTracking !== 'function') continue;
            if (!byEntity.has(def)) byEntity.set(def, []);
            byEntity.get(def).push({ row, columns, keys });
        }
        for (const [def, list] of byEntity) {
            const names = tools.primaryKeys(def);
            if (!names.every(k => this._isValidIdentifier(k))) continue;
            // Every part of the key is asked for by itself: of a key with two parts that can be more rows than these, so fewer at once.
            const size = names.length === 1 ? 500 : 50;
            const together = (values) => JSON.stringify(values.map(String));
            for (let i = 0; i < list.length; i += size) {
                const part = list.slice(i, i + size);
                let q = part[0].row.__context[def.__name].asNoTracking().ignoreQueryFilters();
                names.forEach((k, at) => {
                    const values = [...new Set(part.map(p => p.keys[at]))];
                    q = values.length > 1 ? q.where(`r => r.${k}.any($$)`, values) : q.where(`r => r.${k} == $$`, values[0]);
                });
                const found = await q.toObjectList();
                const stored = new Map(found.map(r => [together(names.map(k => r[k] ?? r[def[k].foreignKey])), r]));
                for (const { row, columns, keys } of part) {
                    const values = part.length === 1 ? found[0] : stored.get(together(keys));
                    if (!values) continue;
                    for (const col of columns) {
                        if (values[col] === undefined) continue;
                        if (putComputed) { putComputed(row, col, values[col]); continue; }
                        if (!def[col].computedSql && !isUnset(tools.dataValue(row, col))) continue;    // given while the default was read
                        row[col] = values[col];
                        noteGiven(row, col);
                    }
                }
            }
        }
    }

    /**
     * Process hasOne relationship
     *
     * @private
     * @param {*} propertyModel - Property value
     * @param {object} entityProperty - Entity property definition
     * @param {string} property - Property name
     * @param {object} currentModel - Current model being inserted
     * @param {object} SQL - SQL result from parent insert
     * @throws {RelationshipError} If relationship entity is not found
     */
    async _processHasOneRelationship(propertyModel, entityProperty, property, currentModel, SQL) {
        // only insert child if user provided a concrete object with data
        if (propertyModel && typeof propertyModel === 'object') {
            // check if model has its own entity
            const modelEntity = currentModel.__entity;
            if (!modelEntity) {
                throw new RelationshipError(
                    `Relationship "${entityProperty.name}" could not be found. Please check if object has correct spelling or if it has been added to the context class`,
                    entityProperty.name,
                    { property }
                );
            }

            // check if property has a value because we dont want this to run on every insert if nothing was added
            // ensure it has some own props; otherwise skip
            const hasOwn = Object.keys(propertyModel).length > MIN_OBJECT_KEYS;
            if (!hasOwn) {
                return;
            }

            if (isSavedRow(propertyModel)) {
                this._moveToOwner(propertyModel, currentModel, entityProperty, property, SQL);
                return;
            }
            tools.note(propertyModel, { __entity: this._resolveRelated(property, entityProperty, currentModel) });
            this._linkToOwner(propertyModel, currentModel, entityProperty, SQL);
            await this.runQueries(propertyModel);

            // Hydrate child back as a tracked instance so subsequent property sets are tracked
            try {
                const childPk = tools.getPrimaryKeyObject(propertyModel.__entity);
                const childId = propertyModel[childPk];

                if (childId !== undefined) {
                    // Validate identifier is safe for SQL queries
                    if (!this._isValidIdentifier(childPk)) {
                        throw new InsertManagerError(
                            `Invalid primary key identifier: ${childPk}`,
                            { childPk, property }
                        );
                    }

                    const ctxSetName = propertyModel.__entity.__name;
                    if (currentModel.__context && currentModel.__context[ctxSetName]) {
                        const trackedChild = await currentModel.__context[ctxSetName]
                            .where(`r => r.${childPk} == $$`, childId)
                            .single();
                        if (trackedChild) {
                            currentModel[property] = trackedChild;
                            this._undo.push(() => {
                                currentModel.__context.detach(trackedChild);
                                currentModel[property] = propertyModel;
                            });
                        }
                    }
                }
            } catch (error) {
                // Log but don't throw - hydration is optional
                console.warn('[InsertManager] Entity hydration failed:', {
                    property,
                    error: error.message,
                    childId: propertyModel[tools.getPrimaryKeyObject(propertyModel.__entity)]
                });
            }
        }
    }

    /**
     * Process array-type relationships (hasMany, hasManyThrough)
     *
     * @private
     * @param {*} propertyModel - Property value (should be array-like)
     * @param {object} entityProperty - Entity property definition
     * @param {string} property - Property name
     * @param {object} currentModel - Current model being inserted
     * @param {object} SQL - SQL result from parent insert
     * @param {string} relationshipType - 'hasMany' or 'hasManyThrough'
     * @throws {RelationshipError} If validation fails or entity not resolved
     */
    async _processArrayRelationship(propertyModel, entityProperty, property, currentModel, SQL, relationshipType) {
        // skip when not provided; only enforce array type if user supplied a value
        if (propertyModel === undefined || propertyModel === null) {
            return;
        }

        if (!tools.checkIfArrayLike(propertyModel)) {
            throw new RelationshipError(
                `Relationship "${entityProperty.name}" must be an array`,
                entityProperty.name,
                { property, relationshipType, receivedType: typeof propertyModel }
            );
        }

        // EF 5+ skip navigation (manyToMany): the array holds TARGET entities
        // (or their keys), not join rows — insert new targets first, then one
        // join row per element.
        if (entityProperty.implicitJoin) {
            await this._processImplicitManyToMany(propertyModel, entityProperty, property, currentModel, SQL);
            return;
        }

        const propertyKeys = Object.keys(propertyModel);
        for (const propertykey of propertyKeys) {
            if (!propertyModel[propertykey]) {
                continue;
            }

            const resolved = this._resolveRelated(property, entityProperty, currentModel);

            // Coerce primitive into object with primary key if user passed an id
            if (typeof propertyModel[propertykey] !== 'object' || propertyModel[propertykey] === null) {
                const childPrimaryKey = tools.getPrimaryKeyObject(resolved);
                const primitiveValue = propertyModel[propertykey];
                propertyModel[propertykey] = {};
                propertyModel[propertykey][childPrimaryKey] = primitiveValue;
            }

            if (isSavedRow(propertyModel[propertykey])) {
                this._moveToOwner(propertyModel[propertykey], currentModel, entityProperty, property, SQL);
                continue;
            }
            tools.note(propertyModel[propertykey], { __entity: resolved });
            this._linkToOwner(propertyModel[propertykey], currentModel, entityProperty, SQL);
            await this.runQueries(propertyModel[propertykey]);
        }
    }

    /**
     * Resolve entity with multiple fallback strategies
     *
     * @private
     * @param {string} property - Property name
     * @param {string} targetName - Target entity name
     * @returns {object|null} Resolved entity or null
     */
    /**
     * manyToMany() on insert: `post.tags = [tagEntity, tagId, { label: 'new' }]`.
     * Persisted targets are referenced by key; new ones are inserted first
     * (EF cascade insert); then a join row per element.
     * @private
     */
    async _processImplicitManyToMany(propertyModel, entityProperty, property, currentModel, SQL) {
        const joinDef = this._resolveNamed(property, entityProperty.foreignTable, currentModel);
        const targetDef = this._resolveNamed(property, entityProperty.targetTable, currentModel);
        if (!joinDef || !targetDef) {
            throw new RelationshipError(
                `manyToMany '${property}': join entity '${entityProperty.foreignTable}' or target '${entityProperty.targetTable}' is not registered on the context.`,
                property, { joinTable: entityProperty.foreignTable, target: entityProperty.targetTable }
            );
        }
        const isBt = (c) => c && typeof c === 'object' && c.relationshipType === 'belongsTo';
        const toThisField = Object.keys(joinDef).find(k => !k.startsWith('__') && isBt(joinDef[k]) && joinDef[k].foreignKey === entityProperty.joinForeignKey);
        const toTargetField = Object.keys(joinDef).find(k => !k.startsWith('__') && isBt(joinDef[k]) && joinDef[k].foreignKey === entityProperty.joinOtherKey);
        if (!toThisField || !toTargetField) {
            throw new RelationshipError(`manyToMany '${property}': join entity '${joinDef.__name}' lacks belongsTo fields for '${entityProperty.joinForeignKey}' / '${entityProperty.joinOtherKey}'.`, property, {});
        }
        const ownerPkName = tools.getPrimaryKeyObject(currentModel.__entity);
        const ownerKeyRaw = tools.dataValue(currentModel, ownerPkName);
        const ownerKey = (ownerKeyRaw === undefined || ownerKeyRaw === null || typeof ownerKeyRaw === 'function') ? SQL.id : ownerKeyRaw;
        const targetPkName = tools.getPrimaryKeyObject(targetDef);
        for (const key of Object.keys(propertyModel)) {
            const el = propertyModel[key];
            if (el === undefined || el === null) continue;
            let targetKey;
            if (typeof el !== 'object') {
                targetKey = el;
            } else {
                targetKey = tools.dataValue(el, targetPkName);
                if (targetKey === undefined || targetKey === null || typeof targetKey === 'function') {
                    tools.note(el, { __entity: targetDef });     // new target: insert it first
                    await this.runQueries(el);
                    targetKey = tools.dataValue(el, targetPkName);
                }
            }
            const row = {};
            row[toThisField] = ownerKey;
            row[toTargetField] = targetKey;
            row.__entity = joinDef;
            await this.runQueries(row);
        }
    }

    /** The entity a hasMany, hasOne or hasManyThrough holds rows of. */
    _resolveRelated(property, entityProperty, owner) {
        const targetName = entityProperty.foreignTable || property;
        const resolved = this._resolveNamed(property, targetName, owner);
        if (!resolved) {
            throw new RelationshipError(
                `Relationship entity for '${property}' could not be resolved. Expected '${targetName}'.`,
                property,
                { targetName, relationshipType: entityProperty.type, availableEntities: this._allEntities.map(e => e.__name) }
            );
        }
        return resolved;
    }

    /** A row that another one carries (`parent.Kids = [child]`) gets that one's key. */
    _linkToOwner(child, owner, list, SQL) {
        const link = linkToOwner(owner.__entity, child.__entity, list);
        const field = link ? link.field : owner.__entity.__name;
        if (tools.dataValue(child, field) === owner) return;        // it points at its owner already, and takes the key itself
        const key = tools.dataValue(owner, tools.getPrimaryKeyObject(owner.__entity));
        child[field] = isKey(key) ? key : SQL.id;
    }

    /** A saved row in the list of a new one gets that one as its parent. The save writes it with its changed rows. */
    _moveToOwner(child, owner, list, property, SQL) {
        if (child.__context !== owner.__context) {
            throw new RelationshipError(
                `'${property}' of a new ${owner.__entity.__name} holds a ${child.__entity.__name} of another context. Take it over first: context.attach(row).`,
                property, { relationshipType: list.type }
            );
        }
        const link = linkToOwner(owner.__entity, child.__entity, list);
        if (link && parentRelations(child.__entity).some(r => r.field === link.field)) child[link.field] = owner;
        else this._linkToOwner(child, owner, list, SQL);
        if (this._onLinked) this._onLinked(child);
    }

    /** As _resolveEntityWithFallback(), with the table prefix of the context first. */
    _resolveNamed(property, targetName, row) {
        const prefix = row.__context?.tablePrefix;
        return (prefix && tools.getEntity(prefix + targetName, this._allEntities)) || this._resolveEntityWithFallback(property, targetName);
    }

    _resolveEntityWithFallback(property, targetName) {
        // Try: exact match → capitalized → property name
        return tools.getEntity(targetName, this._allEntities)
            || tools.getEntity(tools.capitalize(targetName), this._allEntities)
            || tools.getEntity(property, this._allEntities);
    }

    /**
     * Validate identifier is safe for SQL queries
     *
     * @private
     * @param {string} identifier - Identifier to validate
     * @returns {boolean} True if safe
     */
    _isValidIdentifier(identifier) {
        // Allow only alphanumeric and underscore, must start with letter/underscore
        return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(identifier);
    }

    /**
     * The key of each parent the row points at, put on the row's foreign key.
     *
     * @private
     * @param {object} currentModel - Row being inserted
     * @returns {object} What the clean row holds for them: field -> value
     */
    _takeParentKeys(currentModel) {
        const values = {};
        for (const relation of parentRelations(currentModel.__entity)) {
            const key = takeParentKey(currentModel, relation, () => this._resolveNamed(relation.field, relation.table, currentModel));
            if (relation.declared) values[relation.field] = undefined;          // its own column is what is written
            if (isKey(key)) values[relation.declared ? relation.column : relation.field] = key;
        }
        return values;
    }

    _isTimestamp(column) {
        return column === TIMESTAMP_FIELDS.CREATED_AT || column === TIMESTAMP_FIELDS.UPDATED_AT;
    }

    /**
     * Run a column's db.set() for a new row, once for each value, and put the
     * result in both models. Nullable and required columns are treated alike:
     *  - a value that was given, null included, goes through the setter, as it
     *    does when a loaded row is changed; one that already did is kept
     *    (.new() and insert() run it when the value is given);
     *  - a missing value takes the declared default, and the setter gets that;
     *  - with no default, a required column's setter gets what the row answers
     *    (undefined, or its getter's fallback) and may supply the value. A
     *    nullable column stays unset: nobody wrote it, so nothing is converted.
     *
     * @private
     * @param {string} column - Column name
     * @param {object} def - Column definition
     * @param {object} clean - Clean model: what is inserted
     * @param {object} real - The row itself
     */
    _applySetter(column, def, clean, real) {
        const isMissing = (v) => v === undefined || v === null;
        // The value itself, never the getter's reading of it.
        let value = tools.dataValue(real, column);
        if (typeof value === 'function') value = undefined;     // an unset field of a class instance is its definition method
        let converted = tools.isSetterResult(real, column);

        if (isMissing(value)) {
            const required = def.nullable === false && !def.primary;
            let filled = isMissing(def.default) ? undefined : def.default;
            if (isMissing(filled) && required) filled = clean[column];
            if (isMissing(filled) && this._isTimestamp(column)) filled = Date.now().toString();
            if (!isMissing(filled)) {
                value = filled;
                converted = false;
            } else if (def.primary || (value === undefined && !required)) {
                clean[column] = undefined;      // a key without a value is the database's to give
                return;
            }
        }

        if (!converted) value = def.set(value);
        // Bytes in any typed array: the driver gets a Buffer over the same memory.
        if (def.type === 'binary' && ArrayBuffer.isView(value) && !Buffer.isBuffer(value)) {
            value = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }

        clean[column] = value;
        // Into the slot, past the accessor: that would run the setter once more.
        if (tools.hasAccessor(real, column)) tools.setSlot(real, '_' + column, value);
        else real[column] = value;
        tools.noteSetterResult(real, column, value);
    }

    /**
     * Validate entity for nullable fields and if the entity has any values at all
     *
     * @param {object} currentModel - Clean model (no prototypes)
     * @param {object} currentRealModel - Real tracked model
     * @param {object} entityModel - Entity definition
     */
    validateEntity(currentModel, currentRealModel, entityModel) {
        for (const entity of Object.keys(entityModel)) {
            const currentEntity = entityModel[entity];

            if (!Object.prototype.hasOwnProperty.call(entityModel, entity)) {
                continue;
            }

            // Detect non-primitive values (Promise, Array, plain Object) on scalar columns
            const isRelationship = currentEntity.type === RELATIONSHIP_TYPES.BELONGS_TO ||
                currentEntity.type === RELATIONSHIP_TYPES.HAS_MANY ||
                currentEntity.type === RELATIONSHIP_TYPES.HAS_MANY_THROUGH ||
                currentEntity.type === RELATIONSHIP_TYPES.HAS_ONE ||
                currentEntity.relationshipType === RELATIONSHIP_TYPES.BELONGS_TO;

            if (!isRelationship) {
                const val = currentRealModel[entity];
                if (val != null && typeof val === 'object') {
                    // Always reject Promises — no transform/set can meaningfully handle them
                    if (typeof val.then === 'function') {
                        const entityName = entityModel.__name || 'unknown';
                        this._errorModel.isValid = false;
                        this._errorModel.errors.push(
                            `Property '${entity}' on entity '${entityName}' contains a Promise. Did you forget to await an async call?`
                        );
                    } else {
                        // Allow Array/Object if the field has any serializer that can
                        // turn it into a scalar before the SQL insert runs:
                        //   - legacy set() transform (currentEntity.set)
                        //   - field transformer (currentEntity.transform.toDatabase)
                        const hasLegacySet = typeof currentEntity.set === 'function';
                        const hasTransformer = FieldTransformer.hasTransformer(currentEntity)
                            && typeof currentEntity.transform.toDatabase === 'function';
                        const canSerialize = hasLegacySet || hasTransformer;
                        // A binary() column takes bytes: a Buffer, or any
                        // Uint8Array/typed-array view (handed to the driver as
                        // a Buffer over the same memory, no copy).
                        const isBytes = currentEntity.type === 'binary' && ArrayBuffer.isView(val);
                        if (isBytes && !Buffer.isBuffer(val)) {
                            const bytes = Buffer.from(val.buffer, val.byteOffset, val.byteLength);
                            currentModel[entity] = bytes;
                        }

                        if (!canSerialize && !isBytes && !(val instanceof Date)) {
                            const entityName = entityModel.__name || 'unknown';
                            if (Array.isArray(val)) {
                                this._errorModel.isValid = false;
                                this._errorModel.errors.push(
                                    `Property '${entity}' on entity '${entityName}' contains an Array, expected a scalar value`
                                );
                            } else {
                                this._errorModel.isValid = false;
                                this._errorModel.errors.push(
                                    `Property '${entity}' on entity '${entityName}' contains an Object, expected a scalar value`
                                );
                            }
                        }
                    }
                }
            }

            if (!isRelationship && typeof currentEntity.set === 'function') {
                this._applySetter(entity, currentEntity, currentModel, currentRealModel);
                continue;
            }

            // Apply a declared default when the value is missing. Use an
            // explicit undefined/null check, NOT truthiness — a legitimate
            // default of `0`, `false`, or `''` is falsy and must still be
            // applied. Write it into BOTH the clean model (what gets inserted)
            // and the raw model (what the required-field check below reads),
            // mirroring the timestamp auto-population.
            if (currentEntity.default !== undefined && currentEntity.default !== null) {
                if (currentRealModel[entity] === undefined || currentRealModel[entity] === null) {
                    currentRealModel[entity] = currentEntity.default;
                }
                if (currentModel[entity] === undefined || currentModel[entity] === null) {
                    currentModel[entity] = currentEntity.default;
                }
            }

            // SKIP belongs too ----- // call sets for correct data for DB
            if (currentEntity.type !== RELATIONSHIP_TYPES.BELONGS_TO && currentEntity.type !== RELATIONSHIP_TYPES.HAS_MANY) {
                if (currentEntity.relationshipType !== RELATIONSHIP_TYPES.BELONGS_TO) {
                    // Auto-populate common timestamp fields if required and missing
                    if (this._isTimestamp(entity) &&
                        (currentRealModel[entity] === undefined || currentRealModel[entity] === null)) {
                        const nowVal = Date.now().toString();
                        currentRealModel[entity] = nowVal;
                        currentModel[entity] = nowVal;
                    }

                    // primary is always null in an insert so validation insert must be null
                    if (currentEntity.nullable === false && !currentEntity.primary) {
                        const realVal = currentRealModel[entity];
                        const cleanVal = currentModel[entity];
                        let hasValue = (realVal !== undefined && realVal !== null) ||
                            (cleanVal !== undefined && cleanVal !== null);

                        // A blank string is no value, unless the column says allowEmpty
                        const candidate = (realVal !== undefined && realVal !== null) ? realVal : cleanVal;
                        if (hasValue && tools.isMissingValue(currentEntity, candidate)) hasValue = false;

                        // Fallback: check backing field on tracked model if both reads were undefined/null
                        if (!hasValue && currentRealModel) {
                            const backing = tools.getSlot(currentRealModel, '_' + entity);
                            hasValue = (backing !== undefined && backing !== null);
                            if (hasValue) {
                                // normalize into both models so downstream sees it
                                currentRealModel[entity] = backing;
                                currentModel[entity] = backing;
                            }
                        }

                        if (!hasValue) {
                            this._errorModel.isValid = false;
                            const errorMessage = `Entity ${currentModel.__entity.__name} column ${entity} is a required Field`;
                            this._errorModel.errors.push(errorMessage);
                            //throw errorMessage;
                        }
                    }
                }
            }
        }
    }
}

export default InsertManager;

// version 0.0.11
// learn more about seeding info -  https://www.pauric.blog/Database-Updates-and-Migrations-with-Entity-Framework/

import DependencyGraph from './dependencyGraph.js';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as diff from 'deep-object-diff';
import { globSync } from 'glob';
import MigrationTemplate from './migrationTemplate.js';
import { resolveMigrationsDirectory, toPosixPath } from './pathUtils.js';
import { columnOf, hasOwnColumn } from './ddlClauses.js';
import { wordsOf } from './dropNotNull.js';
import { foreignKeysOfClass, keptByParents, withKept } from './foreignKeys.js';

// https://blog.tekspace.io/code-first-multiple-db-context-migration/

// node masterrecord add-migration josh C:\Users\rbatista\Downloads\kollege\freshmen\app\models\context
/** What a class says of a column, as the snapshot has it, which is JSON: null for nothing, and for a function. */
const said = (value) => (value === null || JSON.stringify(value) === undefined ? null : value);

/**
 * What alterColumn() changes of a column, each in one form: an older snapshot leaves out what a newer one
 * has as false. Not its rule, its indexes and its foreign key, which have calls of their own.
 */
const definitionOf = (column) => JSON.stringify([
    column.type, said(column.typeSize), !!column.nullable, said(column.default), said(column.defaultSql) || null,
    column.computedSql ? [column.computedSql, column.computedStored !== false] : null, !!column.unique, !!column.primary, !!column.auto,
]);

/** Has the column another type or length? */
const isRetyped = (a, b) => a.type !== b.type || said(a.typeSize) !== said(b.typeSize);

/** What an index over more than one column says, in one form. */
const indexOf = ({ columns, unique, where }) => JSON.stringify([columns, !!unique, where || null]);

class Migrations{

    #organizeSchemaByTables(oldSchema, newSchema){
            const tables = []
            const seenTableNames = new Set();  // Track processed table names to prevent duplicates

            if(oldSchema.length === 0){
                newSchema.forEach(function (item, _index) {
                    const tableName = item["__name"];

                    // Skip if we've already processed this table name
                    if(seenTableNames.has(tableName)){
                        console.warn(`Warning: Duplicate table definition detected for "${tableName}" - using first occurrence only`);
                        return;
                    }
                    seenTableNames.add(tableName);

                    const table = {
                        name: tableName,
                        new :item,
                        old : {},
                        newColumns : [],
                        newTables : [],
                        deletedColumns : [],
                        updatedColumns : [],
                        newIndexes : [],
                        deletedIndexes : [],
                        newCompositeIndexes : [],
                        deletedCompositeIndexes : [],
                        newSeedData : []
                    }
                    tables.push(table);
                });
            }
            else{
                newSchema.forEach(function (item, _index) {
                    const tableName = item["__name"];

                    // Skip if we've already processed this table name
                    if(seenTableNames.has(tableName)){
                        console.warn(`Warning: Duplicate table definition detected for "${tableName}" - using first occurrence only`);
                        return;
                    }
                    seenTableNames.add(tableName);

                    const table = {
                        name: tableName,
                        old: {},
                        new :item,
                        newColumns : [],
                        newTables : [],
                        deletedColumns : [],
                        updatedColumns : [],
                        newIndexes : [],
                        deletedIndexes : [],
                        newCompositeIndexes : [],
                        deletedCompositeIndexes : [],
                        newSeedData : []
                    }

                    oldSchema.forEach(function (oldItem, _index) {
                        const oldItemName = oldItem["__name"];
                        if(table.name === oldItemName){
                            table.old = oldItem;
                        }
                    });
                    tables.push(table);

                });
            }

            return tables;
    }

    #findDeletedColumns(tables){
            tables.forEach(function (item, _index) {
                let deletedColumn = null;
                if(item.new && item.old){
                    Object.keys(item.old).forEach(function (key) {
                        // Only real column objects carry a `.name`. Metadata keys
                        // like `__name` are plain strings; reading `.name` off them
                        // yields undefined, which used to be pushed as a phantom
                        // deleted column — making hasChanges() spuriously true and
                        // baking a malformed `addColumn({"tableName":"X"})` no-op
                        // into the generated migration's down(). Skip non-columns.
                        // (This guard mirrors #findNewColumns, which already had it.)
                        if(typeof item.old[key] !== "object" || item.old[key] === null){
                            return;
                        }
                        const value = item.old[key].name;
                        if(value === undefined || value === null || value === ''){
                            return;
                        }
                        deletedColumn = null;
                        Object.keys(item.new).forEach(function (newKey) {
                            if(typeof item.new[newKey] !== "object" || item.new[newKey] === null){
                                return;
                            }
                            const newValue = item.new[newKey].name;
                            if(value === newValue){
                                deletedColumn = value;
                            }
                        });
                        if(deletedColumn === null){
                            item.deletedColumns.push(value);
                        }
                    });
                }
            });
            return tables;
    }

    /**
     * The columns the table of an entity has, by name. A belongsTo() has its value in the
     * column of its key, which the class may declare as a field too: that is one column,
     * as it is declared there, with the foreign key of the relation.
     */
    #columnsOf(entity){
        const columns = new Map();
        for (const key of Object.keys(entity || {})) {
            const field = entity[key];
            if (key.startsWith('__') || !field || typeof field !== 'object' || Array.isArray(field) || !field.name) continue;
            if (field.type === 'hasOne' || field.type === 'hasMany' || field.type === 'hasManyThrough') continue;
            const name = columnOf(field);
            if (!columns.has(name)) columns.set(name, { ...(hasOwnColumn(entity, key) ? entity[name] : field), name });
            if (field.relationshipType === 'belongsTo') {
                Object.assign(columns.get(name), {
                    relationshipType: 'belongsTo', foreignKey: name, foreignTable: field.foreignTable, parentTable: field.parentTable, fkConstraint: field.fkConstraint,
                    // The rule of the relation, which may be nullable where the field is not.
                    onDelete: field.onDelete || (field.cascadeOnDelete === false || (entity.__keptByParents || []).includes(name) ? (field.nullable ? 'SET NULL' : 'RESTRICT') : undefined),
                });
            }
        }
        return columns;
    }

    /** Which columns a table gets and loses. What only changes how the class names them is neither. */
    #findColumnChanges(tables){
        for (const item of tables) {
            const before = this.#columnsOf(item.old), after = this.#columnsOf(item.new);
            const isNew = item.newTables.length > 0;
            item.addedColumns = isNew ? [] : this.#inOrder([...after.keys()].filter(name => !before.has(name)), after);
            item.droppedColumns = this.#inOrder([...before.keys()].filter(name => !after.has(name)), before);
        }
        return tables;
    }

    /**
     * New columns as they can be added: one whose computed() or check() names another comes
     * after it.
     */
    #inOrder(names, columns){
        const ordered = new Set(), seen = new Set();
        const add = (name) => {
            if (seen.has(name)) return;
            seen.add(name);
            const { computedSql, check } = columns.get(name);
            const words = wordsOf(`${computedSql || ''} ${check || ''}`);
            for (const other of names) if (other !== name && words.has(other.toLowerCase())) add(other);
            ordered.add(name);
        };
        names.forEach(add);
        return [...ordered];
    }

    /** The same columns as they can be dropped: the last one first when one may need another. */
    #outOfOrder(names, columns){
        return names.some(name => columns.get(name).computedSql || columns.get(name).check) ? [...names].reverse() : names;
    }

    /**
     * The foreign keys of columns that stay which come, go or are another way: { was, is }, null for none. Also
     * the same one, when its column or the one it points at gets another type: no database has both ways at once.
     */
    #findKeyChanges(tables, oldSchema, newSchema){
        const small = (word) => String(word).toLowerCase();
        const items = new Map(tables.map(item => [small(item.name), item]));
        const retyped = (name, column) => {
            const item = items.get(small(name));
            const [was, is] = item ? [item.old, item.new].map(entity => this.#columnsOf(entity).get(column)) : [];
            // MySQL begins or stops to number no column that a foreign key points at.
            return !!was && !!is && (isRetyped(was, is) || said(was.auto) !== said(is.auto));
        };
        const oldKept = withKept(oldSchema, newSchema);
        for (const item of tables) {
            const before = this.#columnsOf(item.old), after = this.#columnsOf(item.new);
            const [old, now] = [[oldKept, item.old], [newSchema, item.new]].map(([all, entity]) => foreignKeysOfClass(all, entity));
            const at = (keys, column) => keys.filter(key => key.column === column);
            const says = (keys) => JSON.stringify(keys.map(({ refTable, onDelete }) => [small(refTable), onDelete]));
            item.keyChanges = [...before.keys()].filter(column => after.has(column)).map(column => ({ column, was: at(old, column), is: at(now, column) }))
                .filter(({ column, was, is }) => (was.length || is.length) && (says(was) !== says(is) || retyped(item.name, column) || is.some(key => retyped(key.refTable, key.refColumn))));
            item.keys = { was: old, is: now };
        }
        return tables;
    }

    // Flag POSSIBLE column renames. Like EF Core, the differ does NOT silently
    // turn a drop+add into a rename — it cannot know whether `title` became
    // `headline` or `title` was dropped and an unrelated `headline` added, and
    // guessing wrong would move the old column's data under the new name. EF
    // scaffolds dropColumn + addColumn and tells you to review and change it to
    // RenameColumn; we do the same, but make the review easy: when exactly ONE
    // deleted column and ONE new column share an identical definition signature,
    // the generated migration carries an advisory comment with the exact
    // renameColumn(...) call to use instead (and add-migration prints a warning).
    #findRenamedColumns(tables){
        const signature = (c) => definitionOf(c) + JSON.stringify([c.relationshipType || null, c.foreignTable || null]);
        tables.forEach((item) => {
            item.possibleRenames = item.possibleRenames || [];
            if (item.droppedColumns.length === 0 || item.addedColumns.length === 0) return;

            const before = this.#columnsOf(item.old), after = this.#columnsOf(item.new);

            const bySigOld = new Map(), bySigNew = new Map();
            for (const name of item.droppedColumns) {
                const s = signature(before.get(name)); if (!bySigOld.has(s)) bySigOld.set(s, []); bySigOld.get(s).push(name);
            }
            for (const name of item.addedColumns) {
                const s = signature(after.get(name)); if (!bySigNew.has(s)) bySigNew.set(s, []); bySigNew.get(s).push(name);
            }
            for (const [s, olds] of bySigOld) {
                const news = bySigNew.get(s);
                if (!news || olds.length !== 1 || news.length !== 1) continue;   // ambiguous -> no advisory
                item.possibleRenames.push({ from: olds[0], to: news[0] });
            }
            if (item.possibleRenames.length && process.env.MR_SILENT_MIGRATIONS !== 'true') {
                for (const r of item.possibleRenames) {
                    console.warn(
                        `[masterrecord:add-migration] ${item.name}: '${r.from}' was removed and '${r.to}' was added with the same definition. ` +
                        `If this is a RENAME, edit the generated migration: replace the dropColumn/addColumn pair with ` +
                        `await this.renameColumn({ tableName: '${item.name}', name: '${r.from}', newName: '${r.to}' }) ` +
                        `(drop + add would DESTROY the column's data).`
                    );
                }
            }
        });
        return tables;
    }

    /** The fields that changed, for `table.<field>` in migrations of before 1.17, which do not say what a column is. */
    #findUpdatedColumns(tables){
        for (const item of tables) {
            const changes = diff.updatedDiff(item.old, item.new);
            for (const key in changes) item.updatedColumns.push({ changes: changes[key], table: item.new[key], tableName: item.name });
        }
        return tables;
    }

    /** The columns that stay and are another way now, whatever it is and whichever field says it. */
    #findAlteredColumns(tables){
        for (const item of tables) {
            const after = this.#columnsOf(item.new);
            item.alteredColumns = [...this.#columnsOf(item.old)].filter(([name, column]) => after.has(name) && definitionOf(column) !== definitionOf(after.get(name))).map(([name]) => name);
        }
        return tables;
    }

    /** The rules (check()) of columns that stay which change, come or go: { was, is }, null for none. */
    #findRuleChanges(tables){
        const rule = ({ name, check, checkName }, tableName) => (check ? { tableName, name, check, ...(checkName ? { checkName } : {}) } : null);
        for (const item of tables) {
            const after = this.#columnsOf(item.new);
            item.ruleChanges = [...this.#columnsOf(item.old)].filter(([name]) => after.has(name))
                .map(([name, column]) => ({ was: rule(column, item.name), is: rule(after.get(name), item.name) }))
                .filter(({ was, is }) => JSON.stringify(was) !== JSON.stringify(is));
        }
        return tables;
    }

    #findNewColumns(tables){
            tables.forEach(function (item, _index) {
                if(item.new && item.old){
                    Object.keys(item.new).forEach(function (key) {
                        if(typeof item.new[key] === "object"){
                            const value = item.new[key].name;
                            let columnNotFound = false;
                            Object.keys(item.old).forEach(function (oldKey) {
                                if(typeof item.old[oldKey] === "object"){
                                    const oldValue = item.old[oldKey].name;
                                    if(value === oldValue){
                                        columnNotFound = true;
                                    }
                                }
                            });

                            if(columnNotFound === false){
                                // this means it did not find the column
                                
                                if(item.new[key].type !== "hasOne" && item.new[key].type !== "hasMany" && item.new[key].type !== "hasManyThrough"){
                                    // if you have to create a new table no need to create the columns
                                    if(item.newTables.length === 0){
                                        item.newColumns.push(value);
                                    }
                                
                                }
                            }
                        }
                        
                    });
                }
                else{
                    console.log("Table object has no old or new values");
                }
            });
            return tables;
    }

    #findNewTables(tables){
        // find new tables 
        tables.forEach(function (item, _index) {
            if(item.new && item.old){
                    if(Object.keys(item.old).length === 0){
                        item.newTables.push(item);
                    }
            }else{
                console.log("Cannot find NEW or and Old Objects");
            }

        });
        return tables;
    }

    // build table to build new migration snapshot
    #buildMigrationObject(oldSchema, newSchema, newSeedData = {}, oldSeedData = {}){

        let tables = this.#organizeSchemaByTables(oldSchema, newSchema);

        tables = this.#findNewTables(tables);
        tables = this.#findNewColumns(tables);
        tables = this.#findDeletedColumns(tables);
        tables = this.#findColumnChanges(tables);
        tables = this.#findRenamedColumns(tables);
        tables = this.#findUpdatedColumns(tables);
        tables = this.#findAlteredColumns(tables);
        tables = this.#findKeyChanges(tables, oldSchema, newSchema);
        tables = this.#findRuleChanges(tables);
        tables = this.#findNewIndexes(tables);
        tables = this.#findDeletedIndexes(tables);
        tables = this.#findNewCompositeIndexes(tables);
        tables = this.#findDeletedCompositeIndexes(tables);
        tables = this.#findNewSeedData(tables, newSeedData, oldSeedData);
        return tables;
    }

    /** What .index() asks for, on the column the field has: { tableName, columnName, indexName }. */
    #indexesOf(entity, tableName){
        const indexes = new Map();
        for (const key of Object.keys(entity || {})) {
            const field = entity[key];
            if (key.startsWith('__') || !field || typeof field !== 'object' || !Array.isArray(field.indexes)) continue;
            for (const indexName of field.indexes) {
                const index = { tableName, columnName: columnOf(field), indexName };
                indexes.set(JSON.stringify([index.columnName, indexName]), index);
            }
        }
        return indexes;
    }

    #findNewIndexes(tables){
        for (const item of tables) {
            // Skip new tables — createTable() in schema.js already creates their indexes
            if (item.newTables.length > 0) continue;
            const before = this.#indexesOf(item.old, item.name);
            for (const [key, index] of this.#indexesOf(item.new, item.name)) if (!before.has(key)) item.newIndexes.push(index);
        }
        return tables;
    }

    #findDeletedIndexes(tables){
        for (const item of tables) {
            const after = this.#indexesOf(item.new, item.name);
            for (const [key, index] of this.#indexesOf(item.old, item.name)) if (!after.has(key)) item.deletedIndexes.push(index);
        }
        return tables;
    }

    #findNewCompositeIndexes(tables) {
        tables.forEach(function (item, _index) {
            // Skip new tables — createTable() in schema.js already creates their composite indexes
            if(item.newTables && item.newTables.length > 0) return;

            if (item.new && item.old) {
                const newComposite = item.new.__compositeIndexes || [];
                const oldComposite = item.old.__compositeIndexes || [];

                newComposite.forEach(function(newIdx) {
                    const exists = oldComposite.some(oldIdx =>
                        oldIdx.name === newIdx.name && indexOf(oldIdx) === indexOf(newIdx)
                    );

                    if (!exists) {
                        const info = {
                            tableName: item.name,
                            columns: newIdx.columns,
                            indexName: newIdx.name,
                            unique: newIdx.unique
                        };
                        if (newIdx.where) info.where = newIdx.where; // partial/filtered index
                        item.newCompositeIndexes.push(info);
                    }
                });
            }
        });
        return tables;
    }

    #findDeletedCompositeIndexes(tables) {
        tables.forEach(function (item, _index) {
            if (item.new && item.old) {
                const newComposite = item.new.__compositeIndexes || [];
                const oldComposite = item.old.__compositeIndexes || [];

                oldComposite.forEach(function(oldIdx) {
                    const exists = newComposite.some(newIdx =>
                        newIdx.name === oldIdx.name && indexOf(oldIdx) === indexOf(newIdx)
                    );

                    if (!exists) {
                        item.deletedCompositeIndexes.push({
                            tableName: item.name,
                            columns: oldIdx.columns,
                            indexName: oldIdx.name,
                            unique: oldIdx.unique,
                            ...(oldIdx.where ? { where: oldIdx.where } : {})    // down() makes it again as it was
                        });
                    }
                });
            }
        });
        return tables;
    }

    /**
     * The seeds no migration holds yet: those of the context, { tableName: [records] },
     * without the ones the snapshot has. A seed for one environment is always written
     * again: the snapshot does not say where the last migration was generated.
     */
    #findNewSeedData(tables, newSeedData, oldSeedData) {
        const written = ({ __rollback, __seedMeta, ...record }) => JSON.stringify(record);
        tables.forEach(function(item) {
            const known = ((oldSeedData || {})[item.name] || []).map(written);
            const seeds = (newSeedData[item.name] || []).filter(record => {
                if (record.__seedEnv && record.__seedEnv.strategy === 'generation-time') return true;
                const at = known.indexOf(written(record));
                if (at === -1) return true;
                known.splice(at, 1);    // two equal rows are two seeds
                return false;
            });
            if (seeds.length > 0) item.newSeedData = seeds;
        });
        return tables;
    }



    findContextFile(executedLocation, contextFileName){
        const files = globSync(`**/*${contextFileName}.js`, {
            cwd: executedLocation,
            dot: true,
            windowsPathsNoEscape: true
        });
        const file = files && files[0] ? path.resolve(executedLocation, files[0]) : null;
        return file;
    }

    async findContext(executedLocation, contextFileName){
        const files = globSync(`**/*${contextFileName}.js`, {
            cwd: executedLocation,
            dot: true,
            windowsPathsNoEscape: true
        });
        const file = files && files[0] ? path.resolve(executedLocation, files[0]) : null;
        if(!file){
            return null;
        }
        const mod = await import(pathToFileURL(file).href);
        const context = (mod && mod.default !== undefined) ? mod.default : mod;
        return {
            context : context,
            fileLocation : file
            }
    }

    // remove hasMany and hasOne and hasManyThrough
    cleanEntities(entities){
        const newEntity = [];
        for (let i = 0; i < entities.length; i++) {
            const entity = entities[i];
            const newObj = {}

            for (const key in entity) {
                if (Object.prototype.hasOwnProperty.call(entity, key)) {
              
                    if(entity[key].type !== "hasOne" && entity[key].type  !== "hasMany" && entity[key].type  !== "hasManyThrough"){
                        // if(entity[key].relationshipType == "belongsTo" ){
                        //     entity[key].name = entity[key].foreignKey;
                        // }
                        newObj[key] = entity[key];
                        // allowEmpty is a rule for saves, not part of the table: in the
                        // snapshot it would read as a changed column
                        if (entity[key] && entity[key].allowEmpty !== undefined) {
                            const { allowEmpty, ...column } = entity[key];
                            void allowEmpty;
                            newObj[key] = column;
                        }
                    }
                }
            }
            const kept = keptByParents(entities, entity);
            if (kept) newObj.__keptByParents = kept;
            newEntity.push(newObj);
        }

        return newEntity;
    }

    // Produce a clean, snapshot-safe copy of the schema: shallow-copy each
    // entity and each column definition, dropping the transient `tableName`
    // key (attached at migration-build time). Functions on column defs
    // (transform/validators/get/set) are not JSON-serializable and are
    // already dropped by JSON.stringify, so omitting them here is harmless.
    #normalizeSchemaForSnapshot(entities){
        if (!Array.isArray(entities)) return entities;
        return entities.map((entity) => {
            if (!entity || typeof entity !== 'object') return entity;
            const cleanEntity = {};
            for (const key of Object.keys(entity)) {
                const value = entity[key];
                if (value && typeof value === 'object' && !Array.isArray(value)) {
                    const { tableName, ...rest } = value; // drop transient tableName
                    void tableName;
                    cleanEntity[key] = rest;
                } else {
                    cleanEntity[key] = value;
                }
            }
            return cleanEntity;
        });
    }

    /** Write the snapshot; returns what the file holds. */
    createSnapShot(snap){
        // Place migrations alongside the Context file by default:
        // <ContextDir>/db/migrations/<context>_contextSnapShot.json
        // BUT: if the context file is already inside db/migrations, use that directly
        // Uses shared utility to prevent duplicate db/migrations in path
        const migrationsDirectory = resolveMigrationsDirectory(snap.file);

        // Ensure migrations directory exists
        if (!fs.existsSync(migrationsDirectory)){
            fs.mkdirSync(migrationsDirectory, { recursive: true });
        }

        const snapshotPath = path.join(migrationsDirectory, `${snap.contextFileName}_contextSnapShot.json`);

        // Store relative paths (portable): values are relative to the snapshot file
        // directory (migrationsDirectory). path.relative() emits backslashes on
        // Windows, which are literal characters on POSIX — normalize to forward
        // slashes so a snapshot generated on Windows deploys cleanly on Linux.
        // (migrationFolder is the literal '.' and snapShotLocation a basename, so
        // neither can carry a separator today.)
        const relContextLocation = toPosixPath(path.relative(migrationsDirectory, snap.file));
        const relMigrationFolder = '.'; // the snapshot sits inside migrationsDirectory
        const relSnapshotLocation = path.basename(snapshotPath);

        // Order seed data by dependencies if context instance is available
        const orderedSeedData = snap.context && snap.context.getOrderedSeedData
            ? snap.context.getOrderedSeedData()
            : snap.contextSeedData || {};

        // Normalize the schema before serializing so the snapshot is
        // DETERMINISTIC: strip the transient `tableName` field that the
        // migration builder may have attached to column objects. It is not
        // part of the schema definition (a column's table is implied by its
        // parent entity's __name), and leaking it produced run-to-run diffs.
        const normalizedSchema = this.#normalizeSchemaForSnapshot(snap.contextEntities);

        const content = {
            contextLocation: relContextLocation,
            migrationFolder: relMigrationFolder,
            snapShotLocation: relSnapshotLocation,
            schema : normalizedSchema,
            seedData: orderedSeedData,
            seedConfig: snap.contextSeedConfig || {},
            // EF 11: the latest migration id is recorded in the snapshot so two
            // branches that each add a migration conflict on merge (surfacing a
            // divergent migration tree) instead of silently diverging.
            latestMigration: snap.latestMigration || null
        };

        const jsonContent = JSON.stringify(content, null, 2);
        try{
            fs.writeFileSync(snapshotPath, jsonContent);
            console.log(`✓ Snapshot created at: ${snapshotPath}`);
            return JSON.parse(jsonContent);
        }catch (e){
            console.log("Cannot write file ", e);
            throw e;
        }
    }

    // validate if schema has changed based on new and old
    buildUpObject(oldSchema, newSchema){
        const tableObj = {}
        const tables = this.#buildMigrationObject(oldSchema, newSchema);

        tables.forEach(function (item, index) {
                    // add new columns for table
                    const columnInfo = tables[index];
                    // Always expose each table under its name so templates like
                    // this.createTable(table.TableName) can safely access it.
                    tableObj[item.name] = columnInfo.new;
                    
                    item.newTables.forEach(function (_column, _ind) {
                        tableObj[item.name] = columnInfo.new;
                    });

                    // NOTE: `tableName` is a transient field the migration
                    // template/query-builder needs to know which table a
                    // column belongs to. It must be attached to a COPY — the
                    // source column objects are shared (cleanEntities shallow-
                    // copies them) with the schema that gets serialized into
                    // the snapshot. Mutating them in place leaked `tableName`
                    // into the snapshot non-deterministically (only on the
                    // columns that happened to change that run), producing
                    // noisy diffs and spurious "schema changed" detections.
                    item.newColumns.forEach(function (column, _ind) {
                        tableObj[column] = { ...columnInfo.new[column], tableName: item.name };
                    });

                    item.deletedColumns.forEach(function (column, _ind) {
                        tableObj[column] = { ...columnInfo.old[column], tableName: item.name };
                    });

                    item.updatedColumns.forEach(function (column, _ind) {
                        tableObj[column.table.name] = column;
                    });

                    if(item.new === null){
                        tableObj["new"] = { ...columnInfo.old, tableName: item.name };
                    }
                
                    tableObj.___table = item;
                });
        return tableObj;
    }

    // Returns true if there are any changes between old and new schema
    hasChanges(oldSchema, newSchema, newSeedData = {}, oldSeedData = {}){
        const tables = this.#buildMigrationObject(oldSchema, newSchema, newSeedData, oldSeedData);
        for(const t of tables){
            if(!t) continue;
            if((t.newTables && t.newTables.length) ||
               (t.addedColumns && t.addedColumns.length) ||
               (t.droppedColumns && t.droppedColumns.length) ||
               (t.alteredColumns && t.alteredColumns.length) ||
               (t.ruleChanges && t.ruleChanges.length) ||
               (t.keyChanges && t.keyChanges.length) ||
               (t.newIndexes && t.newIndexes.length) ||
               (t.deletedIndexes && t.deletedIndexes.length) ||
               (t.newCompositeIndexes && t.newCompositeIndexes.length) ||
               (t.deletedCompositeIndexes && t.deletedCompositeIndexes.length) ||
               (t.newSeedData && t.newSeedData.length) ||
               (t.old === null) || (t.new === null)){
                return true;
            }
        }
        return false;
    }

    /** The table names with every table after those it points at; as registered when they point at each other. */
    #parentsFirst(entities){
        const graph = new DependencyGraph(entities || []);
        graph.buildFromEntities();
        try { return graph.topologicalSort(); }
        catch (_) { return (entities || []).map(entity => entity.__name); }
    }

    // A column's full, JSON-safe definition (for baking a self-contained
    // add/drop into a generated migration): the DDL-relevant fields of one of
    // #columnsOf() plus an explicit tableName. Functions
    // (transform/validators/get/set) are intentionally omitted — they aren't
    // needed for DDL and aren't serializable.
    #columnLiteral(def, tableName){
        const spec = { tableName, name: def.name, type: def.type };
        for (const k of ['nullable', 'default', 'defaultSql', 'computedSql', 'computedStored', 'check', 'checkName', 'unique', 'auto', 'primary', 'typeSize', 'relationshipType', 'foreignKey', 'foreignTable', 'parentTable', 'onDelete', 'fkConstraint']) {
            if (def[k] !== undefined && def[k] !== null) spec[k] = def[k];
        }
        return spec;
    }

    /**
     * The same for alterColumn(), which says all of a column again. Not its check(): that is dropCheck() and
     * addCheck(). And unique() only when it comes or goes: said, it makes an index or drops one.
     */
    #changedLiteral(def, tableName, other){
        const { check: _check, checkName: _checkName, unique, ...spec } = this.#columnLiteral(def, tableName);
        return Boolean(unique) === Boolean(other.unique) ? spec : { ...spec, unique: Boolean(unique) };
    }

    template(name, oldSchema, newSchema, newSeedData = {}, seedConfig = {}, currentEnv = null, oldSeedData = {}){
        const MT = new MigrationTemplate(name);
        // Determine current environment if not provided
        if (!currentEnv) {
            currentEnv = process.env.NODE_ENV || process.env.master || 'development';
        }
        const tables = this.#buildMigrationObject(oldSchema, newSchema, newSeedData, oldSeedData);
        const self = this;
        const isNew = (item) => !!(item.newTables && item.newTables.length);

        // The tables with seeds, parents first: the caller gives them in that order.
        const names = Object.keys(newSeedData);
        const seeded = tables.filter(item => item.newSeedData && item.newSeedData.length > 0)
            .sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
        // down() takes them out before anything else, children first. A new table goes with its rows.
        [...seeded].reverse().forEach((item) => {
            if (!isNew(item)) MT.seedDataDown("down", item.name, item.newSeedData, seedConfig);
        });

        // A foreign key goes before anything else changes, and comes after all of it: its parent may be new,
        // and may have another type.
        for (const { keyChanges } of tables) for (const { was, is } of keyChanges) {
            for (const key of was) MT.dropForeignKey("up", key, !is.length);
            for (const key of is) MT.dropForeignKey("down", key, !was.length);
        }

        tables.forEach(function (item, _index) {
            const before = self.#columnsOf(item.old), after = self.#columnsOf(item.new);
            const literalOf = (columns, column, side) => self.#columnLiteral({ ...columns.get(column), ...self.#ruleOf(item.keys[side], column) }, item.name);
            // (Whole-table create/drop is handled below via item.newTables /
            //  item.deletedColumns. The previous `if (item.old === null)` /
            //  `if (item.new === null)` branches here referenced an undefined
            //  `column` and never ran — old/new are always {} or an object,
            //  never null — so they were dead, broken code and were removed.)

            item.newTables.forEach(function (_column, _ind) {
                MT.createTable("up", item.name);
            });

            // Possible renames: like EF, emit drop + add (below) but flag the
            // likely rename in the migration so the developer can swap in the
            // data-preserving renameColumn call before applying.
            (item.possibleRenames || []).forEach(function (r) {
                MT.renameAdvisory("up",   { tableName: item.name, name: r.from, newName: r.to });
                MT.renameAdvisory("down", { tableName: item.name, name: r.to,   newName: r.from });
            });

            // Going back, an index goes before the columns it names: SQLite refuses to drop
            // a column that an index still uses. A new table takes its indexes along.
            item.newIndexes.forEach((indexInfo) => MT.createIndex("down", indexInfo));
            item.newCompositeIndexes.forEach((indexInfo) => MT.createCompositeIndex("down", indexInfo));

            // Going forward too, for an index over a column that goes: MySQL takes it along with
            // its last column, and refuses to leave a unique one with fewer when the values repeat. Also
            // for one whose name a new index takes, and over a column that gets another type or
            // length: MySQL has no index over a whole text(). The others stay until the new ones are there.
            const newNames = new Set([...item.newIndexes, ...item.newCompositeIndexes].map(indexInfo => indexInfo.indexName));
            const retyped = (a, b) => !!a && !!b && isRetyped(a, b);
            const columnsOf = ({ columns, columnName, where }) => [...(columns || [columnName]), ...[...before.keys()].filter(name => where && wordsOf(typeof where === 'string' ? where : JSON.stringify(where).replace(/"/g, ' ')).has(name.toLowerCase()))];
            const goesFirst = (indexInfo) => newNames.has(indexInfo.indexName)
                || columnsOf(indexInfo).some(column => item.droppedColumns.includes(column) || retyped(before.get(column), after.get(column)));
            item.deletedIndexes.filter(goesFirst).forEach((indexInfo) => MT.dropIndex("up", indexInfo));
            item.deletedCompositeIndexes.filter(goesFirst).forEach((indexInfo) => MT.dropCompositeIndex("up", indexInfo));

            // A rule goes before the columns change, for it may not fit the new type or name a
            // column that goes, and the new one comes after.
            item.ruleChanges.forEach(({ was, is }) => {
                if (was) MT.dropCheck("up", was);
                if (is) MT.dropCheck("down", is);
            });

            // First the columns that come, then those that change, then those that go: a computed()
            // may change from one that goes to one that comes.
            // Bake the FULL column spec into the generated
            // migration (self-contained) instead of `table.<col>`, which was
            // re-derived from a live snapshot↔entities diff at apply time and
            // silently no-op'd on any database whose diff was empty (snapshot
            // already advanced by the first DB migrated).
            item.addedColumns.forEach((column) => MT.addColumn("up", literalOf(after, column, 'is')));
            item.droppedColumns.forEach((column) => MT.addColumn("down", literalOf(before, column, 'was')));

            // up applies the NEW definition, down restores the OLD one (EF's Down reverts the change rather than re-applying it).
            item.alteredColumns.forEach((name) => {
                MT.alterColumn("up", self.#changedLiteral(after.get(name), item.name, before.get(name)));
                MT.alterColumn("down", self.#changedLiteral(before.get(name), item.name, after.get(name)));
            });

            self.#outOfOrder(item.droppedColumns, before).forEach((column) => MT.dropColumn("up", self.#columnLiteral(before.get(column), item.name)));
            self.#outOfOrder(item.addedColumns, after).forEach((column) => MT.dropColumn("down", self.#columnLiteral(after.get(column), item.name)));

            item.ruleChanges.forEach(({ was, is }) => {
                if (is) MT.addCheck("up", is);
                if (was) MT.addCheck("down", was);
            });

            item.newIndexes.forEach(function (indexInfo, _index) {
                MT.createIndex("up", indexInfo);
            });

            item.deletedIndexes.filter(indexInfo => !goesFirst(indexInfo)).forEach((indexInfo) => MT.dropIndex("up", indexInfo));

            item.newCompositeIndexes.forEach(function (indexInfo, _index) {
                MT.createCompositeIndex("up", indexInfo);
            });

            item.deletedCompositeIndexes.filter(indexInfo => !goesFirst(indexInfo)).forEach((indexInfo) => MT.dropCompositeIndex("up", indexInfo));

            // ... and one that up() dropped comes back once its columns are there again.
            item.deletedIndexes.forEach((indexInfo) => MT.dropIndex("down", indexInfo));
            item.deletedCompositeIndexes.forEach((indexInfo) => MT.dropCompositeIndex("down", indexInfo));

        });

        for (const { keyChanges } of tables) for (const { was, is } of keyChanges) {
            for (const key of is) MT.addForeignKey("up", key);
            for (const key of was) MT.addForeignKey("down", key);
        }

        seeded.forEach((item) => MT.seedData("up", item.name, item.newSeedData, currentEnv));
        // Children before parents: a table that others still point at cannot be dropped.
        const order = this.#parentsFirst(newSchema);
        tables.filter(isNew).sort((a, b) => order.indexOf(b.name) - order.indexOf(a.name))
            .forEach((item) => MT.dropTable("down", item.name));

        for (const name of this.classesGone(oldSchema, newSchema)) MT.classGone(name);

        return MT.get();
    }

    /**
     * The classes that are not in the context any more. Nobody but the developer knows what becomes of their
     * tables: a class can move to another context of the same database, or get another name.
     */
    classesGone(oldSchema, newSchema){
        const now = new Set((newSchema || []).map(entity => String(entity.__name).toLowerCase()));
        return (oldSchema || []).map(entity => entity.__name).filter(name => !now.has(String(name).toLowerCase()));
    }

    /** What the parent's class says of deleting it, where the relation itself says nothing. */
    #ruleOf(keys, column){
        const key = keys.find(one => one.column === column);
        return key && key.onDelete !== 'CASCADE' ? { onDelete: key.onDelete } : {};
    }

}

export default Migrations;
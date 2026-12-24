import { defaultSqlClause, computedClause, checkClause, assertDdlOptions, compositePrimaryKeyClause, hasOwnColumn, seedText } from "./ddlClauses.js";

/**
 * A name in brackets, so that a table or column named order, group or index is
 * a name and no SQL word. A caller may also give what is no plain name, which
 * stays as it is: a name with quotes of its own, main.T, or, for the column of
 * an index, an expression such as lower(email).
 */
const q = (name) => (/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(name) ? `[${name}]` : name);

// verison 0.0.7
class migrationSQLiteQuery {

    #tempTableName = "_temp_alter_column_update"
    
    #getTableColumns(table){
        const columnList = [];
        for (const key in table) {
            if(typeof table[key] === "object"){
                const col = table[key];
                // Skip relationship-only fields
                if(col.type === 'hasOne' || col.type === 'hasMany' || col.type === 'hasManyThrough'){
                    continue;
                }
                if(hasOwnColumn(table, key)) continue;
                // Map belongsTo to its foreignKey name
                const name = (col.relationshipType === 'belongsTo' && col.foreignKey) ? col.foreignKey : col.name;
                columnList.push(q(name));
            }
        }
        return columnList.join(',');
    }

    #columnMapping(table, suppressPk = false){
        /*
        var mapping = {
            "name": "id", // if this chnages then call rename column
            "type": "integer", // if this changes then call altercolumn 
            "primary": false, // is primary key 
            "nullable": false, // is nullable 
            "unique": true, // vlaue has to be uniqe
            "auto": true, // sets the value to AUTOINCREMENT
            "cascadeOnDelete": true,
            "lazyLoading": true,
            "isNavigational": false
        
        }
        */
        // name TEXT NOT NULL,

        // suppressPk: part of a composite key -> emitted as a table-level PRIMARY KEY (a, b)
        const auto = (table.auto && !suppressPk) ? " AUTOINCREMENT":"";
        const primaryKey = (table.primary && !suppressPk) ? " PRIMARY KEY" : "";
        const nullName = (table.nullable && !(table.primary && suppressPk)) ? "" : " NOT NULL";
        const unique = (table.unique && !(table.primary && suppressPk)) ? " UNIQUE" : "";   // primary() implies unique; a composite key is unique as a whole
        const type = this.#typeManager(table.type);
        let colName = table.name;
        if(table.relationshipType === 'belongsTo' && table.foreignKey){
            colName = table.foreignKey;
        }
        colName = q(colName);
        // DEFAULT clause
        let defaultClause = "";
        if(table.default !== undefined && table.default !== null){
            let def = table.default;
            if(table.type === 'boolean'){
                def = (def === true || def === 'true') ? 1 : 0;
                defaultClause = ` DEFAULT ${def}`;
            }
            else if(table.type === 'integer' || table.type === 'float' || table.type === 'decimal'){
                defaultClause = ` DEFAULT ${def}`;
            }
            else{
                const esc = String(def).replace(/'/g, "''");
                defaultClause = ` DEFAULT '${esc}'`;
            }
        }

        assertDdlOptions(table);
        if (table.computedSql) {
            // DB-generated: no default / PK / autoincrement; the ORM never writes it.
            return `${colName} ${type}${computedClause(table, 'sqlite')}${nullName}${unique}${checkClause(table, q)}`;
        }
        return `${colName} ${type}${nullName}${defaultClause || defaultSqlClause(table, 'sqlite')}${checkClause(table, q)}${unique}${primaryKey}${auto}`;
    }

    // Public accessor for the resolved SQLite column type (affinity) of a
    // masterrecord type. Used by schema.syncTable to decide whether a column's
    // type actually changes at SQLite's affinity level — e.g. string and text
    // both resolve to TEXT, so string -> text is a no-op (no rebuild needed).
    resolveColumnType(type){
        return this.#typeManager(type);
    }

    #typeManager(type){
        switch(type) {
            case "string":
            case "text":
            case "mediumtext":
            case "longtext":
            case "uuid":
                // SQLite TEXT is unlimited; MEDIUMTEXT/LONGTEXT/UUID collapse to
                // TEXT for cross-engine portability.
                return "TEXT"
            case "time":
            case "date":
            case "datetime":
            case "timestamp":
                return "TEXT"
            case "boolean":
            case "integer":
            case "int":
            case "bigint":
                return "INTEGER"
            case "float":
            case "decimal":
                return "REAL"
            case "binary":
            case "blob":
                return "BLOB"
            case "json":
            case "jsonb":
                return "TEXT"
            default:
                // Fallback for unknown types so we never emit `undefined`.
                return "TEXT"
        }
    }

    alterColumn(fullTable, table){
        if(table){
            table.newName = this.#tempTableName;
            return {
                1 : this.renameTable(table),
                2 : this.createTable(fullTable),
                3 : this.insertInto(table.tableName, fullTable),
                4 : this.dropTable(this.#tempTableName)
            }
        }
        else{
            console.log("table information is null")
        }
    }


    addColum(table){
        // If a full column spec is provided, map it to a proper SQLite column definition
        if(table.column){
            const def = this.#columnMapping(table.column);
            return `ALTER TABLE ${q(table.tableName)}
        ADD COLUMN ${def}`;
        }
        // Fixed: Support direct column definitions (when table itself IS the column spec)
        // This matches MySQL/PostgreSQL behavior for explicit column definitions
        if(table.type && table.tableName && table.name){
            return `ALTER TABLE ${q(table.tableName)}
        ADD COLUMN ${this.columnDefinition(table)}`;
        }
        // Only a name: a column without a type. Or a whole definition ('note TEXT NOT NULL'), which stays as it is.
        return `ALTER TABLE ${q(table.tableName)}
        ADD COLUMN ${q(table.name)}`;

        /*
            column definations
            NULL
            TEXT. The value is a text string, stored using the database encoding (UTF-8, UTF-16BE or UTF-16LE).
            BLOB. The value is a blob of data, stored exactly as it was input
            INTEGER,
            real
        */
    }

    /** A column as it stands in the text of its table. inKey: the primary key is a clause of the table. */
    columnDefinition(table, inKey = false){
        // A new belongsTo column carries its FOREIGN KEY inline (SQLite
        // allows REFERENCES on ADD COLUMN; the column must default to NULL
        // when foreign keys are enforced, which schema.js ensures).
        return this.#columnMapping(table, inKey) + (table.__fkRef ? this.columnReferencesClause(table.__fkRef) : '');
    }

    dropColumn(table){
        /*
        SQLite added DROP COLUMN in 3.35 (2021). SQLite does NOT support
        `IF EXISTS` on DROP COLUMN; idempotency is handled one level up
        in schema.dropColumn() which checks via getTableInfo before
        emitting this DDL. Square brackets quote the identifiers for
        consistency with the rest of the SQLite engine output.
        */
        return `ALTER TABLE [${table.tableName}] DROP COLUMN [${table.name}]`
    }

    insertInto(name, table){
        return `INSERT INTO ${q(name)} (${this.#getTableColumns(table)})
        SELECT ${this.#getTableColumns(table)} FROM ${this.#tempTableName}`;
    }

    createTable(table){
        let queryVar = "";
        const compositePk = compositePrimaryKeyClause(table, q);   // '' unless 2+ primary columns
        for (const key in table) {
            // Skip metadata properties (indexes, __compositeIndexes, __name, etc.)
            if(key === 'indexes' || key.startsWith('__')){
                continue;
            }

            if(typeof table[key] === "object"){
                const col = table[key];
                // Skip relationship-only fields
                if(col.type === 'hasOne' || col.type === 'hasMany' || col.type === 'hasManyThrough'){
                    continue;
                }
                if(hasOwnColumn(table, key)) continue;

                // Whitelist: Only process objects that look like column definitions
                // Valid columns must have 'name' and 'type' properties
                if(!col.name || !col.type){
                    continue;
                }

                queryVar += `${this.#columnMapping(col, !!compositePk)}, `;
            }
        }
        if (compositePk) queryVar += `${compositePk}, `;   // EF HasKey(a, b): table-level PRIMARY KEY (a, b)

        // FOREIGN KEY constraints (resolved by schema.js into table.__foreignKeys).
        // SQLite cannot ADD CONSTRAINT after the fact, so they must be inline.
        for (const fk of (table.__foreignKeys || [])) {
            queryVar += `${this.foreignKeyClause(fk)}, `;
        }

        return `CREATE TABLE IF NOT EXISTS "${table.__name}" (${queryVar.replace(/,\s*$/, "")});`;

            /*
                INTEGER PRIMARY KEY AUTOINCREMENT
                    all these are equal to interger
                INT
                INTEGER
                TINYINT
                SMALLINT
                MEDIUMINT
                BIGINT
                UNSIGNED BIG INT
                INT2
                INT8 
            */
    }


    dropTable(name){
        // IF EXISTS keeps dropTable idempotent — consistent with createTable's
        // `IF NOT EXISTS` and dropColumn's skip-if-gone, and matching the Postgres
        // builder. A migration that DROPs a legacy table which never existed on a
        // fresh install is then a no-op instead of a hard failure.
        return `DROP TABLE IF EXISTS "${name}"`
    }

    renameTable(table){
        return `ALTER TABLE "${table.tableName}" RENAME TO "${table.newName}"`;
    }

    renameColumn(table){
        return `ALTER TABLE ${q(table.tableName)} RENAME COLUMN ${q(table.name)} TO ${q(table.newName)}`
    }

    /** Table-level FOREIGN KEY clause (inline in CREATE TABLE). */
    foreignKeyClause(fk){
        return `CONSTRAINT [${fk.name}] FOREIGN KEY ([${fk.column}]) REFERENCES [${fk.refTable}]([${fk.refColumn}]) ON DELETE ${fk.onDelete || 'CASCADE'}`;
    }

    /** Column-level REFERENCES clause (SQLite allows it on ADD COLUMN). */
    columnReferencesClause(fk){
        return ` REFERENCES [${fk.refTable}]([${fk.refColumn}]) ON DELETE ${fk.onDelete || 'CASCADE'}`;
    }

    // SQLite has no ALTER TABLE ... ADD/DROP CONSTRAINT: constraints live in
    // CREATE TABLE (inline above) or via a table rebuild (schema.syncTable).
    addForeignKey(_fk){ return null; }
    dropForeignKey(_fk){ return null; }

    createIndex(indexInfo){
        const indexName = indexInfo.indexName === true
            ? `idx_${indexInfo.tableName.toLowerCase()}_${indexInfo.columnName.toLowerCase()}`
            : indexInfo.indexName;
        const uniqueKeyword = indexInfo.unique ? 'UNIQUE ' : '';
        // Partial/filtered index — SQLite supports `WHERE <predicate>` (3.8+).
        // `where` is a raw, developer-authored SQL predicate (like the table/
        // column identifiers), not user input.
        const whereClause = indexInfo.where ? ` WHERE ${indexInfo.where}` : '';
        return `CREATE ${uniqueKeyword}INDEX IF NOT EXISTS ${q(indexName)} ON ${q(indexInfo.tableName)}(${q(indexInfo.columnName)})${whereClause}`;
    }

    dropIndex(indexInfo){
        const indexName = indexInfo.indexName === true
            ? `idx_${indexInfo.tableName.toLowerCase()}_${indexInfo.columnName.toLowerCase()}`
            : indexInfo.indexName;
        return `DROP INDEX IF EXISTS ${q(indexName)}`;
    }

    createCompositeIndex(indexInfo){
        const columns = indexInfo.columnsSql || indexInfo.columns.map(q).join(', ');
        const uniqueKeyword = indexInfo.unique ? 'UNIQUE ' : '';
        const whereClause = indexInfo.where ? ` WHERE ${indexInfo.where}` : '';
        return `CREATE ${uniqueKeyword}INDEX IF NOT EXISTS ${q(indexInfo.indexName)} ON ${q(indexInfo.tableName)}(${columns})${whereClause}`;
    }

    dropCompositeIndex(indexInfo){
        return `DROP INDEX IF EXISTS ${q(indexInfo.indexName)}`;
    }

    /**
     * Build the DDL statements that create an FTS5 full-text index on a
     * SQLite table. The strategy is "external content" mode (the FTS5
     * virtual table mirrors columns from the source table without
     * duplicating storage), plus AFTER INSERT/UPDATE/DELETE triggers that
     * keep the FTS5 table in sync with the source table.
     *
     * @param {object} info
     * @param {string} info.tableName - Source table.
     * @param {string[]} info.columns - Columns to index (in order).
     * @param {string} [info.ftsTableName] - Override FTS table name.
     *   Defaults to `<tableName>_fts`.
     * @returns {string[]} Ordered list of DDL statements to execute.
     */
    createFullTextIndex(info){
        const ftsTable = info.ftsTableName || `${info.tableName}_fts`;
        const cols = info.columns.map(q).join(', ');
        const newCols = info.columns.map(c => `new.[${c}]`).join(', ');
        const oldCols = info.columns.map(c => `old.[${c}]`).join(', ');

        return [
            // External-content FTS5 virtual table — rowid maps to source PK 'id'.
            `CREATE VIRTUAL TABLE IF NOT EXISTS [${ftsTable}] USING fts5(${cols}, content=[${info.tableName}], content_rowid=id)`,

            // Sync triggers
            `CREATE TRIGGER IF NOT EXISTS [${info.tableName}_ai] AFTER INSERT ON [${info.tableName}] BEGIN
                INSERT INTO [${ftsTable}](rowid, ${cols}) VALUES (new.id, ${newCols});
            END`,
            `CREATE TRIGGER IF NOT EXISTS [${info.tableName}_ad] AFTER DELETE ON [${info.tableName}] BEGIN
                INSERT INTO [${ftsTable}]([${ftsTable}], rowid, ${cols}) VALUES('delete', old.id, ${oldCols});
            END`,
            `CREATE TRIGGER IF NOT EXISTS [${info.tableName}_au] AFTER UPDATE ON [${info.tableName}] BEGIN
                INSERT INTO [${ftsTable}]([${ftsTable}], rowid, ${cols}) VALUES('delete', old.id, ${oldCols});
                INSERT INTO [${ftsTable}](rowid, ${cols}) VALUES (new.id, ${newCols});
            END`,
        ];
    }

    /**
     * Re-derive the FTS5 index from its content table (FTS5 'rebuild'), so
     * rows written before the index existed are indexed.
     */
    rebuildFullTextIndex(info){
        const ftsTable = info.ftsTableName || `${info.tableName}_fts`;
        if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ftsTable)){ throw new Error(`rebuildFullTextIndex: '${ftsTable}' is not an identifier`); }
        return [`INSERT INTO [${ftsTable}]([${ftsTable}]) VALUES('rebuild')`];
    }

    /**
     * Drop the FTS5 virtual table and the sync triggers created by
     * createFullTextIndex.
     */
    dropFullTextIndex(info){
        const ftsTable = info.ftsTableName || `${info.tableName}_fts`;
        return [
            `DROP TRIGGER IF EXISTS [${info.tableName}_au]`,
            `DROP TRIGGER IF EXISTS [${info.tableName}_ad]`,
            `DROP TRIGGER IF EXISTS [${info.tableName}_ai]`,
            `DROP TABLE IF EXISTS [${ftsTable}]`,
        ];
    }

    /**
     * SEED DATA METHODS
     * Support for inserting seed data during migrations
     */

    /**
     * Insert seed data into a table
     * @param {string} tableName - Name of the table
     * @param {Object} data - Data object with column names as keys
     * @returns {string} INSERT query
     */
    insertSeedData(tableName, data){
        const columns = Object.keys(data).filter(k => !k.startsWith('__'));
        const values = columns.map(col => {
            const val = data[col];
            if(val === null || val === undefined){
                return 'NULL';
            }
            if(typeof val === 'boolean'){
                return val ? '1' : '0';  // SQLite INTEGER for boolean
            }
            if(typeof val === 'number'){
                return val;
            }
            // Escape strings
            const escaped = seedText(val);
            return `'${escaped}'`;
        });

        const columnList = columns.map(q).join(', ');
        const valueList = values.join(', ');

        return `INSERT INTO ${q(tableName)} (${columnList}) VALUES (${valueList})`;
    }

    /**
     * Insert multiple seed records at once
     * @param {string} tableName - Name of the table
     * @param {Array} dataArray - Array of data objects
     * @returns {string} Bulk INSERT query
     */
    bulkInsertSeedData(tableName, dataArray){
        if(!dataArray || dataArray.length === 0){
            return '';
        }

        const firstRow = dataArray[0];
        const columns = Object.keys(firstRow).filter(k => !k.startsWith('__'));
        const columnList = columns.map(q).join(', ');

        const valueRows = dataArray.map(data => {
            const values = columns.map(col => {
                const val = data[col];
                if(val === null || val === undefined){
                    return 'NULL';
                }
                if(typeof val === 'boolean'){
                    return val ? '1' : '0';
                }
                if(typeof val === 'number'){
                    return val;
                }
                const escaped = seedText(val);
                return `'${escaped}'`;
            });
            return `(${values.join(', ')})`;
        });

        return `INSERT INTO ${q(tableName)} (${columnList}) VALUES ${valueRows.join(', ')}`;
    }

    /**
     * Update seed data (useful for down migrations)
     * @param {string} tableName - Name of the table
     * @param {Object} data - Data to update
     * @param {Object} where - WHERE conditions
     * @returns {string} UPDATE query
     */
    updateSeedData(tableName, data, where){
        const setClause = Object.keys(data)
            .filter(k => !k.startsWith('__'))
            .map(col => {
                const val = data[col];
                if(val === null || val === undefined){
                    return `${q(col)} = NULL`;
                }
                if(typeof val === 'boolean'){
                    return `${q(col)} = ${val ? '1' : '0'}`;
                }
                if(typeof val === 'number'){
                    return `${q(col)} = ${val}`;
                }
                const escaped = seedText(val);
                return `${q(col)} = '${escaped}'`;
            })
            .join(', ');

        const whereClause = Object.keys(where)
            .map(col => {
                const val = where[col];
                if(val === null || val === undefined){
                    return `${q(col)} IS NULL`;
                }
                if(typeof val === 'boolean'){
                    return `${q(col)} = ${val ? '1' : '0'}`;
                }
                if(typeof val === 'number'){
                    return `${q(col)} = ${val}`;
                }
                const escaped = seedText(val);
                return `${q(col)} = '${escaped}'`;
            })
            .join(' AND ');

        return `UPDATE ${q(tableName)} SET ${setClause} WHERE ${whereClause}`;
    }

    /**
     * Delete seed data (useful for down migrations)
     * @param {string} tableName - Name of the table
     * @param {Object} where - WHERE conditions
     * @returns {string} DELETE query
     */
    deleteSeedData(tableName, where){
        const whereClause = Object.keys(where)
            .map(col => {
                const val = where[col];
                if(val === null || val === undefined){
                    return `${q(col)} IS NULL`;
                }
                if(typeof val === 'boolean'){
                    return `${q(col)} = ${val ? '1' : '0'}`;
                }
                if(typeof val === 'number'){
                    return `${q(col)} = ${val}`;
                }
                const escaped = seedText(val);
                return `${q(col)} = '${escaped}'`;
            })
            .join(' AND ');

        return `DELETE FROM ${q(tableName)} WHERE ${whereClause}`;
    }


}


export default migrationSQLiteQuery;


/*
 ADDING NEW COLUMN SQLITE 
     There are some restrictions on the new column:
            The new column cannot have a UNIQUE or PRIMARY KEY constraint.
            If the new column has a NOT NULL constraint, you must specify a default value for the column other than a NULL value.
            The new column cannot have a default of CURRENT_TIMESTAMP, CURRENT_DATE, and CURRENT_TIME, or an expression.
            If the new column is a foreign key and the foreign key constraint check is enabled, the new column must accept a default value NULL.

*/

/*

DROPING A COLUMN SQLITE 
        Possible reasons why the DROP COLUMN command can fail include:

                The column is a PRIMARY KEY or part of one.
                The column has a UNIQUE constraint.
                The column is indexed.
                The column is named in the WHERE clause of a partial index.
                The column is named in a table or column CHECK constraint not associated with the column being dropped.
                The column is used in a foreign key constraint.
                The column is used in the expression of a generated column.
                The column appears in a trigger or view.

*/
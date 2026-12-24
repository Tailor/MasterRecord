import { defaultSqlClause, computedClause, checkClause, assertDdlOptions, compositePrimaryKeyClause, hasOwnColumn, seedText } from "./ddlClauses.js";
import { triggerName, vectorOf } from "../QueryLanguage/postgresSearch.js";
// Version 1.0.0 - PostgreSQL migration query builder
/** The length of a db.string(n) column: a whole number from 1 to 65535, else 255. */
function stringLength(size){
    const n = Number(size);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 255;
}

class migrationPostgresQuery {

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
                columnList.push(`"${name}"`);
            }
        }
        return columnList.join(',');
    }

    #columnMapping(table, suppressPk = false){
        /*
        var mapping = {
            "name": "id", // if this changes then call rename column
            "type": "integer", // if this changes then call altercolumn
            "primary": false, // is primary key
            "nullable": false, // is nullable
            "unique": true, // value has to be unique
            "auto": true, // sets the value to SERIAL/BIGSERIAL
            "cascadeOnDelete": true,
            "lazyLoading": true,
            "isNavigational": false
        }
        */

        // PostgreSQL uses SERIAL for auto-increment, not separate AUTO_INCREMENT keyword
        let auto = "";
        // suppressPk: part of a composite key -> emitted as a table-level PRIMARY KEY (a, b)
        let primaryKey = (table.primary && !suppressPk) ? " PRIMARY KEY" : "";
        const nullName = (table.nullable && !(table.primary && suppressPk)) ? "" : " NOT NULL";
        const unique = (table.unique && !(table.primary && suppressPk)) ? " UNIQUE" : "";   // primary() implies unique; a composite key is unique as a whole

        // For PostgreSQL, if auto-increment primary key, use SERIAL or BIGSERIAL
        let type;
        if(table.auto && table.primary && !suppressPk && (table.type === 'integer' || table.type === 'int')){
            type = "SERIAL";  // Auto-incrementing integer
            auto = "";
            primaryKey = " PRIMARY KEY";
        } else if(table.auto && table.primary && !suppressPk && table.type === 'bigint'){
            type = "BIGSERIAL";
            auto = "";
            primaryKey = " PRIMARY KEY";
        } else {
            type = this.typeManager(table.type, table.typeSize);
        }

        let tableName = table.name;
        if(table.relationshipType === 'belongsTo' && table.foreignKey){
            tableName = table.foreignKey;
        }

        let defaultValue = "";
        if(table.default !== undefined && table.default !== null){
            let def = table.default;
            if(table.type === 'boolean' || table.type === 'bool'){
                // PostgreSQL uses TRUE/FALSE for booleans
                def = (def === true || def === 'true') ? 'TRUE' : 'FALSE';
                defaultValue = ` DEFAULT ${def}`;
            }
            else if(table.type === 'integer' || table.type === 'float' || table.type === 'decimal'){
                defaultValue = ` DEFAULT ${def}`;
            }
            else{
                const esc = String(def).replace(/'/g, "''");
                defaultValue = ` DEFAULT '${esc}'`;
            }
        }

        assertDdlOptions(table);
        const q = (n) => '"' + String(n).replace(/"/g, '""') + '"';
        if (table.computedSql) {
            // DB-generated (Postgres: STORED only); no default / PK / serial.
            return `${q(tableName)} ${type}${computedClause(table, 'postgres')}${nullName}${unique}${checkClause(table, q)}`;
        }
        return `${q(tableName)} ${type}${nullName}${defaultValue || defaultSqlClause(table, 'postgres')}${checkClause(table, q)}${unique}${primaryKey}${auto}`;
    }

    typeManager(type, size){
        switch(type) {
            case "string":
                // db.string(n) (1.43.0): VARCHAR(n); db.string() stays VARCHAR(255).
                return `VARCHAR(${stringLength(size)})`
            case "text":
            case "mediumtext":
            case "longtext":
                // PostgreSQL TEXT is unlimited — MySQL's MEDIUMTEXT/LONGTEXT
                // sizing has no analogue here; collapse to TEXT for portability.
                return "TEXT"
            case "float":
                // JavaScript numbers are doubles; REAL kept only 24 bits (about 7 digits).
                return "DOUBLE PRECISION"
            case "decimal":
                return "DECIMAL"
            case "datetime":
            case "timestamp":
            case "date":
            case "time":
                // Match the SQLite engine, which stores every temporal type as
                // TEXT "for cross-engine portability": masterrecord apps write
                // epoch-millis / ISO strings into these columns (entity get/set
                // hooks like `db.get((v) => v || Date.now())`), which native
                // TIME/TIMESTAMP/DATE columns reject at INSERT
                // ("column is of type time without time zone but expression is
                // of type bigint"). TEXT keeps the engines interchangeable.
                return "TEXT"
            case "boolean":
            case "bool":
                return "BOOLEAN"  // PostgreSQL native boolean type
            case "integer":
            case "int":
                return "INTEGER"
            case "bigint":
                return "BIGINT"
            case "binary":
                return "BYTEA"  // PostgreSQL binary data type
            case "blob":
                return "BYTEA"
            case "json":
                return "JSON"
            case "jsonb":
                return "JSONB"  // PostgreSQL binary JSON (more efficient)
            case "uuid":
                return "UUID"   // PostgreSQL native UUID type
            default:
                return "TEXT"
        }
    }

    /**
     * SQL that makes a value of one type into one of another, also where PostgreSQL has no cast between the
     * two. A text keeps to the plain form: a cast would cut a value that is too long for VARCHAR(n), where the
     * plain form is an error.
     *
     * @param {string} value - SQL
     * @param {string} from - Its type, as information_schema has it
     * @param {string} to - The new one, as typeManager() has it
     */
    castOf(value, from, to){
        const kind = (type) => (/^(smallint|integer|bigint|numeric|decimal|real|double|float)/i.test(type) ? 'number' : /^(character|varchar|text)/i.test(type) ? 'text' : String(type).toLowerCase());
        const [old, now] = [kind(from), kind(to)];
        const isJson = (one) => one === 'json' || one === 'jsonb';
        if(old === now) return now === 'text' ? value : `${value}::${to}`;
        if(old === 'bytea') return `convert_from(${value}, 'UTF8')${now === 'text' ? '' : `::${to}`}`;
        if(now === 'bytea') return `convert_to(${value}::text, 'UTF8')`;
        if(now === 'text') return value;
        if(old === 'boolean' && now === 'number') return `${value}::integer::${to}`;
        if(old === 'number' && now === 'boolean') return `(${value} <> 0)`;
        if(isJson(now) && !isJson(old) && old !== 'text') return `to_json(${value})::${to}`;
        // The value in it, not its text: "5" is 5.
        if(isJson(old) && !isJson(now)) return `(${value} #>> '{}')::${to}`;
        // No value of one is a value of the other, but a column can have none.
        if(old === 'uuid' || now === 'uuid') return `${value}::text::${to}`;
        return `${value}::${to}`;
    }

    /** table is the altered field; `from`: the type that the column has, when that is known. */
    alterColumn(table, from = 'text'){
        if(table){
            // PostgreSQL uses different syntax for ALTER COLUMN
            // ALTER TABLE table_name ALTER COLUMN column_name TYPE new_type;
            // buildUpObject exposes column entries FLAT ({...columnDef, tableName});
            // older callers pass a nested { table: columnDef, tableName } shape.
            // Accept both — the nested access crashed generated CatchUp
            // migrations with "Cannot read properties of undefined ('name')".
            const col = table.table || table;
            const colName = col.name;
            const tableName = table.tableName;
            const type = this.typeManager(col.type, col.typeSize);

            // Build ALTER statements - PostgreSQL requires separate statements for different changes
            const statements = [];

            // Change type. PostgreSQL turns no text into another type unless told
            // how. A computed column is computed again, and takes no USING.
            const value = this.castOf(`"${colName}"`, from, type);
            const using = col.computedSql || value === `"${colName}"` ? '' : ` USING ${value}`;
            statements.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" TYPE ${type}${using}`);

            // Change nullability
            if(col.nullable === false){
                statements.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" SET NOT NULL`);
            } else if(col.nullable === true){
                statements.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" DROP NOT NULL`);
            }

            // Change default
            if(col.default !== undefined && col.default !== null){
                let def = col.default;
                if(col.type === 'boolean'){
                    def = (def === true || def === 'true') ? 'TRUE' : 'FALSE';
                    statements.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" SET DEFAULT ${def}`);
                } else if(col.type === 'integer' || col.type === 'float'){
                    statements.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" SET DEFAULT ${def}`);
                } else {
                    const esc = String(def).replace(/'/g, "''");
                    statements.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" SET DEFAULT '${esc}'`);
                }
            }

            // Default EXPRESSION (EF HasDefaultValueSql)
            if ((col.default === undefined || col.default === null) && col.defaultSql) {
                statements.push(`ALTER TABLE "${tableName}" ALTER COLUMN "${colName}" SET${defaultSqlClause(col, 'postgres')}`);
            }

            // Return array of statements or join them with semicolons
            return statements.join('; ');
        }
        else{
            console.log("table information is null");
            return null;
        }
    }

    addColum(table){
        // Fixed: Use columnMapping to generate full column definition with constraints
        // This includes NOT NULL, DEFAULT, UNIQUE, PRIMARY KEY
        if(table.type && table.tableName && table.name){
            const def = this.#columnMapping(table);
            return `ALTER TABLE "${table.tableName}"
        ADD COLUMN ${def}`;
        }
        // Fallback for legacy behavior with just realDataType
        return `ALTER TABLE "${table.tableName}"
        ADD COLUMN "${table.name}" ${table.realDataType}`;
    }

    dropColumn(table){
        /*
        PostgreSQL DROP COLUMN is more flexible than SQLite
        Can drop columns with constraints if CASCADE is used.
        `IF EXISTS` makes drop-column migrations idempotent: re-running a
        migration after a failed/partial earlier run no longer errors with
        `column "X" does not exist`.
        */
        return `ALTER TABLE "${table.tableName}" DROP COLUMN IF EXISTS "${table.name}"`;
    }

    insertInto(name, table){
        return `INSERT INTO "${name}" (${this.#getTableColumns(table)})
        SELECT ${this.#getTableColumns(table)} FROM "${this.#tempTableName}"`;
    }

    createTable(table){
        let queryVar = "";
        const compositePk = compositePrimaryKeyClause(table, (n) => '"' + String(n).replace(/"/g, '""') + '"');

        for (const key in table) {
            // Skip metadata properties (indexes, __compositeIndexes, __name, etc.)
            if(key === 'indexes' || key.startsWith('__')){
                continue;
            }

            if(typeof table[key] === "object"){
                const col = table[key];

                if(col.type !== "hasOne" && col.type !== "hasMany" && col.type !== "hasManyThrough" && !hasOwnColumn(table, key)){
                    // Whitelist: Only process objects that look like column definitions
                    // Valid columns must have 'name' and 'type' properties
                    if(!col.name || !col.type){
                        continue;
                    }

                    queryVar += `${this.#columnMapping(col, !!compositePk)}, `;
                }
            }
        }
        if (compositePk) queryVar += `${compositePk}, `;   // EF HasKey(a, b)

        const completeQuery = `CREATE TABLE IF NOT EXISTS "${table.__name}" (${queryVar.replace(/,\s*$/, "")});`;
        return completeQuery;
    }

    dropTable(name){
        return `DROP TABLE IF EXISTS "${name}"`;
    }

    /** FOREIGN KEY constraint added after both tables exist. */
    addForeignKey(fk){
        return `ALTER TABLE "${fk.tableName}" ADD CONSTRAINT "${fk.name}" FOREIGN KEY ("${fk.column}") REFERENCES "${fk.refTable}" ("${fk.refColumn}") ON DELETE ${fk.onDelete || 'CASCADE'}`;
    }

    addCheck(rule){
        return `ALTER TABLE "${rule.tableName}" ADD${checkClause(rule, (n) => '"' + String(n).replace(/"/g, '""') + '"')}`;
    }

    dropCheck(rule){
        return `ALTER TABLE "${rule.tableName}" DROP CONSTRAINT "${rule.checkName.replace(/"/g, '""')}"`;
    }

    dropForeignKey(fk){
        return `ALTER TABLE "${fk.tableName}" DROP CONSTRAINT IF EXISTS "${fk.name}"`;
    }

    renameTable(table){
        return `ALTER TABLE "${table.tableName}" RENAME TO "${table.newName}"`;
    }

    renameColumn(table){
        return `ALTER TABLE "${table.tableName}" RENAME COLUMN "${table.name}" TO "${table.newName}"`;
    }

    createIndex(indexInfo){
        const indexName = indexInfo.indexName === true
            ? `idx_${indexInfo.tableName.toLowerCase()}_${indexInfo.columnName.toLowerCase()}`
            : indexInfo.indexName;
        const uniqueKeyword = indexInfo.unique ? 'UNIQUE ' : '';
        // Partial/filtered index — Postgres supports `WHERE <predicate>`.
        // `where` is a raw, developer-authored SQL predicate (not user input).
        const whereClause = indexInfo.where ? ` WHERE ${indexInfo.where}` : '';
        return `CREATE ${uniqueKeyword}INDEX IF NOT EXISTS "${indexName}" ON "${indexInfo.tableName}"("${indexInfo.columnName}")${whereClause}`;
    }

    dropIndex(indexInfo){
        const indexName = indexInfo.indexName === true
            ? `idx_${indexInfo.tableName.toLowerCase()}_${indexInfo.columnName.toLowerCase()}`
            : indexInfo.indexName;
        return `DROP INDEX IF EXISTS "${indexName}"`;
    }

    createCompositeIndex(indexInfo){
        const columns = indexInfo.columnsSql || indexInfo.columns.map(c => `"${c}"`).join(', ');
        const uniqueKeyword = indexInfo.unique ? 'UNIQUE ' : '';
        const whereClause = indexInfo.where ? ` WHERE ${indexInfo.where}` : '';
        return `CREATE ${uniqueKeyword}INDEX IF NOT EXISTS "${indexInfo.indexName}" ON "${indexInfo.tableName}"(${columns})${whereClause}`;
    }

    dropCompositeIndex(indexInfo){
        return `DROP INDEX IF EXISTS "${indexInfo.indexName}"`;
    }

    /**
     * Default name for the tsvector column added by createFullTextIndex.
     */
    _ftsColumnName() { return '__tsv'; }

    /**
     * Default name for the GIN index added by createFullTextIndex.
     */
    _ftsIndexName(tableName, indexName) {
        return indexName || `idx_${tableName.toLowerCase()}_fts`;
    }

    /**
     * Default name for the trigger function maintained by createFullTextIndex.
     */
    _ftsTriggerFunctionName(tableName) {
        return `${tableName.toLowerCase()}_tsv_update`;
    }

    /**
     * Default name for the trigger maintained by createFullTextIndex.
     */
    _ftsTriggerName(tableName) {
        return triggerName(tableName);
    }

    /**
     * The function that fills the tsvector column of a written row. search()
     * reads in it which columns the index has and how their words are labelled
     * (QueryLanguage/postgresSearch.js).
     */
    _ftsTriggerFunction(info, config) {
        // $masterrecord$ dollar-quoted to avoid collision with any
        // user-supplied content in column defaults.
        return `CREATE OR REPLACE FUNCTION "${this._ftsTriggerFunctionName(info.tableName)}"() RETURNS trigger AS $masterrecord$
BEGIN
    NEW."${this._ftsColumnName()}" := ${vectorOf(info.columns, config, 'NEW.')};
    RETURN NEW;
END
$masterrecord$ LANGUAGE plpgsql`;
    }

    /**
     * Build the DDL statements that create a Postgres tsvector full-text
     * index on a table. The strategy:
     *   1. Add a tsvector column (`__tsv` by default).
     *   2. Create the function that fills it.
     *   3. Backfill it from existing rows using to_tsvector('english', ...).
     *   4. Create a GIN index on the column.
     *   5. Create a BEFORE INSERT/UPDATE trigger that keeps __tsv in sync.
     *
     * @param {object} info
     * @param {string} info.tableName
     * @param {string[]} info.columns - Source columns whose words go into the tsvector. A search in
     *   some of them is quickest for the first three.
     * @param {string} [info.indexName] - Override the GIN index name.
     * @param {string} [info.config='english'] - Postgres text-search config.
     * @returns {string[]} Ordered list of DDL statements.
     */
    createFullTextIndex(info){
        const cfg = info.config || 'english';
        const tsvCol = this._ftsColumnName();
        const idxName = this._ftsIndexName(info.tableName, info.indexName);
        const fnName = this._ftsTriggerFunctionName(info.tableName);
        const trgName = this._ftsTriggerName(info.tableName);

        return [
            // 1. Add the tsvector column if it doesn't exist
            `ALTER TABLE "${info.tableName}" ADD COLUMN IF NOT EXISTS "${tsvCol}" tsvector`,
            // 2. Trigger function — before the backfill: when the trigger exists
            //    already, that UPDATE runs it.
            this._ftsTriggerFunction(info, cfg),
            // 3. Backfill existing rows
            `UPDATE "${info.tableName}" SET "${tsvCol}" = ${vectorOf(info.columns, cfg)}`,
            // 4. GIN index for fast @@ matching
            `CREATE INDEX IF NOT EXISTS "${idxName}" ON "${info.tableName}" USING GIN ("${tsvCol}")`,
            // 5. Trigger — drop and recreate so config changes apply on re-run.
            `DROP TRIGGER IF EXISTS "${trgName}" ON "${info.tableName}"`,
            `CREATE TRIGGER "${trgName}" BEFORE INSERT OR UPDATE ON "${info.tableName}"
                FOR EACH ROW EXECUTE FUNCTION "${fnName}"()`,
        ];
    }

    /**
     * Recompute the tsvector column of every existing row (what
     * createFullTextIndex's backfill does), and the function that fills it for
     * later ones: an index made before 1.56.0 gets its labels here. Needs the
     * indexed columns.
     */
    rebuildFullTextIndex(info){
        if(!Array.isArray(info.columns) || info.columns.length === 0){
            throw new Error('rebuildFullTextIndex on PostgreSQL requires { tableName, columns: [...] } (the columns createFullTextIndex indexed)');
        }
        const ident = /^[A-Za-z_][A-Za-z0-9_]*$/;
        for(const c of info.columns){ if(!ident.test(c)) throw new Error(`rebuildFullTextIndex: '${c}' is not an identifier`); }
        const cfg = info.config || 'english';
        if(!ident.test(cfg)){ throw new Error(`rebuildFullTextIndex: '${cfg}' is not a text search configuration name`); }
        return [
            this._ftsTriggerFunction(info, cfg),
            `UPDATE "${info.tableName}" SET "${this._ftsColumnName()}" = ${vectorOf(info.columns, cfg)}`,
        ];
    }

    /**
     * Drop the trigger, function, index, and tsvector column created by
     * createFullTextIndex.
     */
    dropFullTextIndex(info){
        const tsvCol = this._ftsColumnName();
        const idxName = this._ftsIndexName(info.tableName, info.indexName);
        const fnName = this._ftsTriggerFunctionName(info.tableName);
        const trgName = this._ftsTriggerName(info.tableName);

        return [
            `DROP TRIGGER IF EXISTS "${trgName}" ON "${info.tableName}"`,
            `DROP FUNCTION IF EXISTS "${fnName}"()`,
            `DROP INDEX IF EXISTS "${idxName}"`,
            `ALTER TABLE "${info.tableName}" DROP COLUMN IF EXISTS "${tsvCol}"`,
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
                return val ? 'TRUE' : 'FALSE';
            }
            if(typeof val === 'number'){
                return val;
            }
            // Escape strings
            const escaped = seedText(val);
            return `'${escaped}'`;
        });

        const columnList = columns.map(c => `"${c}"`).join(', ');
        const valueList = values.join(', ');

        return `INSERT INTO "${tableName}" (${columnList}) VALUES (${valueList})`;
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
        const columnList = columns.map(c => `"${c}"`).join(', ');

        const valueRows = dataArray.map(data => {
            const values = columns.map(col => {
                const val = data[col];
                if(val === null || val === undefined){
                    return 'NULL';
                }
                if(typeof val === 'boolean'){
                    return val ? 'TRUE' : 'FALSE';
                }
                if(typeof val === 'number'){
                    return val;
                }
                const escaped = seedText(val);
                return `'${escaped}'`;
            });
            return `(${values.join(', ')})`;
        });

        return `INSERT INTO "${tableName}" (${columnList}) VALUES ${valueRows.join(', ')}`;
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
                    return `"${col}" = NULL`;
                }
                if(typeof val === 'boolean'){
                    return `"${col}" = ${val ? 'TRUE' : 'FALSE'}`;
                }
                if(typeof val === 'number'){
                    return `"${col}" = ${val}`;
                }
                const escaped = seedText(val);
                return `"${col}" = '${escaped}'`;
            })
            .join(', ');

        const whereClause = Object.keys(where)
            .map(col => {
                const val = where[col];
                if(val === null || val === undefined){
                    return `"${col}" IS NULL`;
                }
                if(typeof val === 'boolean'){
                    return `"${col}" = ${val ? 'TRUE' : 'FALSE'}`;
                }
                if(typeof val === 'number'){
                    return `"${col}" = ${val}`;
                }
                const escaped = seedText(val);
                return `"${col}" = '${escaped}'`;
            })
            .join(' AND ');

        return `UPDATE "${tableName}" SET ${setClause} WHERE ${whereClause}`;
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
                    return `"${col}" IS NULL`;
                }
                if(typeof val === 'boolean'){
                    return `"${col}" = ${val ? 'TRUE' : 'FALSE'}`;
                }
                if(typeof val === 'number'){
                    return `"${col}" = ${val}`;
                }
                const escaped = seedText(val);
                return `"${col}" = '${escaped}'`;
            })
            .join(' AND ');

        return `DELETE FROM "${tableName}" WHERE ${whereClause}`;
    }
}

export default migrationPostgresQuery;

/**
 * PostgreSQL Data Types Reference:
 *
 * NATIVE_DATABASE_TYPES = {
 *   primary_key: "SERIAL PRIMARY KEY" or "BIGSERIAL PRIMARY KEY",
 *   string:      VARCHAR(255),
 *   text:        TEXT,
 *   integer:     INTEGER,
 *   bigint:      BIGINT,
 *   float:       DOUBLE PRECISION,
 *   decimal:     DECIMAL,
 *   datetime:    TIMESTAMP,
 *   timestamp:   TIMESTAMP,
 *   timestamptz: TIMESTAMPTZ,
 *   time:        TIME,
 *   date:        DATE,
 *   binary:      BYTEA,
 *   boolean:     BOOLEAN,
 *   json:        JSON,
 *   jsonb:       JSONB (recommended over JSON for performance),
 *   uuid:        UUID,
 *   xml:         XML
 * }
 *
 * Key PostgreSQL Differences:
 * 1. AUTO_INCREMENT → SERIAL or BIGSERIAL
 * 2. Backticks (`) → Double quotes (") for identifiers
 * 3. TINYINT → BOOLEAN (true/false instead of 0/1)
 * 4. BLOB → BYTEA
 * 5. Multiple ALTER COLUMN statements (can't combine TYPE and NOT NULL)
 * 6. Native JSON and JSONB support
 * 7. Native UUID support
 * 8. IF EXISTS supported in DROP TABLE
 * 9. More flexible DROP COLUMN (supports CASCADE)
 *
 * Seed Data Methods:
 * - insertSeedData(tableName, data): Insert single record
 * - bulkInsertSeedData(tableName, dataArray): Insert multiple records
 * - updateSeedData(tableName, data, where): Update existing records
 * - deleteSeedData(tableName, where): Delete records
 */

/*

Supported column types:
:binary
:boolean
:date
:datetime
:decimal
:float
:integer
:bigint
:primary_key
:references
:string
:text
:time
:timestamp

Reserved Property Names:
- Properties starting with '__' (double underscore) are reserved for internal metadata
- 'indexes' property is reserved for index definitions
- These properties are automatically skipped during table creation in migration queries

*/

// version 0.0.5
class EntityModel {
    
    constructor(name){
        this.obj = {
            name: name,
            type: null,
            relationshipType: null,
            typeSize : null,
            primary : null,
            default : null,
            virtual : null,
            foreignKey : null,
            nullable : true, // no
            unique : false,
            auto : false,
            cascadeOnDelete : true,
            lazyLoading : true,
            isNavigational : false,
            skipGetFunction :false,
            valueConversion : true
            
        }
    }

    type(type, size){
        this.obj.type = type;
        this.obj.typeSize = size;
        return this;
    }

    /**
     * A string column. `db.string()` is VARCHAR(255) on PostgreSQL and MySQL;
     * `db.string(n)` (1.43.0) is VARCHAR(n), n a whole number 1..65535. SQLite
     * stores every string as TEXT and enforces no length. Use db.text() for
     * unbounded text on every engine.
     */
    string(length){
        this.obj.type = "string";
        if(length !== undefined && length !== null){
            const n = Number(length);
            if(!Number.isInteger(n) || n < 1 || n > 65535){
                throw new Error(`masterrecord: db.string(length) takes a whole number from 1 to 65535, got ${JSON.stringify(length)} (use db.text() for unbounded text).`);
            }
            this.obj.typeSize = n;
        }
        return this;
    }

    text(){
        this.obj.type = "text";
        return this;
    }

    /**
     * Medium-length text. On MySQL emits `MEDIUMTEXT` (up to ~16 MB).
     * On SQLite and PostgreSQL collapses to `TEXT` (already unlimited there),
     * so the same entity definition works portably across engines.
     */
    mediumtext(){
        this.obj.type = "mediumtext";
        return this;
    }

    /**
     * Long-form text. On MySQL emits `LONGTEXT` (up to ~4 GB).
     * On SQLite and PostgreSQL collapses to `TEXT` (already unlimited there).
     */
    longtext(){
        this.obj.type = "longtext";
        return this;
    }

    integer(){
        this.obj.type = "integer";
        return this;
    }

    time(){
        this.obj.type = "time";
        return this;
    }

    // Date/time columns: TEXT on every engine. A Date is stored as ISO 8601
    // text in UTC; text is stored as given (see dates.js).
    date(){
        this.obj.type = "date";
        return this;
    }

    datetime(){
        this.obj.type = "datetime";
        return this;
    }

    timestamp(){
        this.obj.type = "timestamp";
        return this;
    }

    boolean(){
        this.obj.type = "boolean";
        return this;
    }

    // Numeric columns beyond integer: REAL on SQLite, native on MySQL/Postgres.
    float(){
        this.obj.type = "float";
        return this;
    }

    /**
     * A number with decimals: `db.decimal(12, 2)` is DECIMAL(12, 2) on PostgreSQL and MySQL, twelve digits of which two
     * are decimals. Without a size PostgreSQL keeps every one, and MySQL ten. SQLite has REAL for both.
     */
    decimal(precision, scale = 0){
        this.obj.type = "decimal";
        if(precision === undefined) return this;
        const fits = (n, least, most) => Number.isInteger(n) && n >= least && n <= most;
        if(!fits(precision, 1, 65) || !fits(scale, 0, Math.min(precision, 30))){
            throw new Error(`decimal(precision, scale): a precision of 1 to 65 and a scale of 0 to 30 that is not above it, got decimal(${precision}, ${scale})`);
        }
        this.obj.typeSize = `${precision},${scale}`;
        return this;
    }

    bigint(){
        this.obj.type = "bigint";
        return this;
    }

    // Stored as TEXT/JSON depending on engine. Pair with .get()/.set() (or a
    // transformer) to (de)serialize objects automatically.
    json(){
        this.obj.type = "json";
        return this;
    }

    /**
     * Owned / complex type stored as JSON in one column — Entity Framework Core
     * `OwnsOne(e => e.Address, b => b.ToJson())` / `ComplexProperty`.
     *
     *   address(db){ db.owned(Address); }     // class with fields; hydrated on read
     *   meta(db){ db.owned(); }                // plain object / array
     *
     * The value is serialized with JSON on write and parsed on read (into an
     * instance of the class when one is given). Nested mutations
     * (`user.address.city = 'x'`) are detected at saveChanges() by comparing
     * the serialized value to the loaded one (EF DetectChanges on complex
     * properties). A custom transform() still wins if you set one.
     */
    owned(OwnedClass){
        if (OwnedClass !== undefined && OwnedClass !== null && typeof OwnedClass !== 'function') {
            throw new Error('masterrecord: owned(Class) expects a class (or no argument for a plain object).');
        }
        this.obj.type = "json";
        this.obj.owned = true;
        this.obj.ownedType = OwnedClass || null;
        if (!this.obj.transform) {
            const hydrate = (o) => (OwnedClass && o && typeof o === 'object' && !Array.isArray(o)) ? Object.assign(new OwnedClass(), o) : o;
            this.obj.transform = {
                toDatabase: (v) => (v === undefined || v === null) ? v : (typeof v === 'string' ? v : JSON.stringify(v)),
                fromDatabase: (v) => {
                    if (v === undefined || v === null) return v;
                    if (typeof v !== 'string') return hydrate(v);
                    if (v === '') return null;
                    try { return hydrate(JSON.parse(v)); } catch (_) { return v; }
                },
            };
        }
        return this;
    }

    // Universally-unique identifier column (TEXT on SQLite).
    uuid(){
        this.obj.type = "uuid";
        return this;
    }

    // Raw binary column (BLOB).
    binary(){
        this.obj.type = "binary";
        return this;
    }

    // maxLength(amount){
    //     this.obj.maxLength = amount;
    //     return this;
    // }

    // will stop cascade delete which means it will stop not auto delete relationship
    stopCascadeOnDelete(){
        this.obj.cascadeOnDelete = false;
        return this;
    }
    
    // is this obj a primary key
    primary(){
        this.obj.primary = true;
        this.obj.nullable = false;
        this.obj.unique = true;
        return this;
    }
    
    // allows ablity to get back primaryKey on insert automaticlly return on insert
    auto(){
        this.obj.auto = true;
        return this;
    }

    /**
     * Mark this column as an optimistic-concurrency token (EF Core's
     * IsConcurrencyToken / [ConcurrencyCheck]). Its ORIGINAL value (as loaded)
     * is added to the WHERE clause of every UPDATE/DELETE of the row:
     *   UPDATE ... WHERE id = ? AND <col> = <original>
     * If the row was changed by someone else since it was loaded, 0 rows match
     * and saveChanges() throws ConcurrencyError instead of silently overwriting.
     * The application is responsible for setting a new value when it changes
     * the row (e.g. a GUID) — or use rowVersion() to have the ORM do it.
     */
    concurrencyToken(){
        this.obj.concurrencyToken = true;
        return this;
    }

    /**
     * An ORM-managed integer version column (EF Core's IsRowVersion, but
     * application-managed so it works identically on SQLite, MySQL and
     * PostgreSQL). It is a concurrency token that saveChanges() increments
     * atomically on every UPDATE (`SET <col> = <col> + 1 ... WHERE <col> =
     * <original>`); you never set it yourself. Defaults to 0, NOT NULL.
     */
    rowVersion(){
        if (!this.obj.type) this.obj.type = 'integer';
        this.obj.concurrencyToken = true;
        this.obj.rowVersion = true;
        this.obj.nullable = false;
        if (this.obj.default === undefined || this.obj.default === null) this.obj.default = 0;
        return this;
    }

    // sets the default value in the DB
    default(value){
        this.obj.default = value;
        return this;
    }

    /**
     * Database-side default EXPRESSION (EF Core `HasDefaultValueSql`), e.g.
     * `db.datetime().defaultSql('CURRENT_TIMESTAMP')` or `defaultSql("gen_random_uuid()")`.
     * Unlike default(value) the SQL is emitted verbatim (parenthesized when it is
     * not a literal / CURRENT_*), so it can be any expression the engine accepts.
     */
    defaultSql(sql){
        if (typeof sql !== 'string' || !sql.trim()) throw new Error('masterrecord: defaultSql(sql) requires a non-empty SQL string.');
        this.obj.defaultSql = sql.trim();
        return this;
    }

    /**
     * Computed column (EF Core `HasComputedColumnSql`): the database derives the
     * value from an expression — `GENERATED ALWAYS AS (<sql>) STORED|VIRTUAL`.
     * The ORM never writes it (skipped on INSERT/UPDATE) and reads it back after
     * insert. `stored` defaults to true; Postgres supports STORED only.
     * @example priceCents(db){ db.integer().computed('CAST(price * 100 AS INTEGER)'); }
     */
    computed(sql, { stored = true } = {}){
        if (typeof sql !== 'string' || !sql.trim()) throw new Error('masterrecord: computed(sql) requires a non-empty SQL expression.');
        this.obj.computedSql = sql.trim();
        this.obj.computedStored = stored !== false;
        return this;
    }

    /**
     * CHECK constraint on this column (EF Core `HasCheckConstraint`):
     * `db.integer().check('qty >= 0', 'CK_Product_qty')`. The name is optional.
     */
    check(sql, name){
        if (typeof sql !== 'string' || !sql.trim()) throw new Error('masterrecord: check(sql) requires a non-empty SQL predicate.');
        this.obj.check = sql.trim();
        this.obj.checkName = name || null;
        return this;
    }

    get(func){
        this.obj.get = func;
        return this;
    }

    set(func){
        this.obj.set = func;
        return this;
    }

    unique(){
        this.obj.unique = true; // yes
        return this;

    }

    /**
     * Adds an index to this column definition.
     *
     * Note: The 'indexes' property is metadata and will be automatically skipped
     * during table creation. Properties starting with '__' are also reserved for
     * internal metadata and filtered during schema processing.
     *
     * @param {string} indexName - Optional custom name for the index. If not provided,
     *                              a default name will be generated.
     * @returns {EntityModel} Returns this for method chaining
     */
    index(indexName){
        if(!this.obj.indexes){
            this.obj.indexes = [];
        }
        this.obj.indexes.push(indexName || true);
        return this;
    }

    // this means that it can be an empty field
    nullable(){
        this.obj.nullable = true; // yes
        return this; 
    }

    /**
     * The column must have a value. A blank string ('' or only spaces) counts
     * as missing for insert(), add() and a change of a saved row (a row made
     * with new() may have one); `notNullable({ allowEmpty: true })`
     * (1.44.0, EF Core's `[Required(AllowEmptyStrings = true)]`) accepts it in
     * a string or text column and still refuses null and undefined. The column
     * is NOT NULL either way: the option changes no table and needs no migration.
     */
    notNullable(options){
        if (options !== undefined) {
            const isObject = options !== null && typeof options === 'object' && !Array.isArray(options);
            const unknown = isObject ? Object.keys(options).filter((k) => k !== 'allowEmpty') : [];
            if (!isObject || unknown.length || typeof options.allowEmpty !== 'boolean') {
                throw new Error(`masterrecord: notNullable() on '${this.obj.name}' takes { allowEmpty: true | false }${unknown.length ? `, not '${unknown.join("', '")}'` : ''}.`);
            }
        }
        this.obj.nullable = false; // no
        if (options?.allowEmpty) this.obj.allowEmpty = true;
        else delete this.obj.allowEmpty;
        return this;
    }

    //allows you to stop lazy loading because lazy loading is added by default
    lazyLoadingOff(){
        this.obj.lazyLoading = false;
        return this;
    }

    valueConversion(bool){
        this.obj.valueConversion = bool;
        return this;
    }

    // allows you to add custom field transformers for serialization/deserialization
    transform(transformObj){
        this.obj.transform = transformObj;
        return this;
    }

    // Marks the field as virtual. It is stored in a column all the same: migrations, saves and queries do not look at this.
    virtual(){
        this.obj.virtual = true;
        return this;
    }

    hasMany(foreignTable, foreignKey){
        if(foreignKey === undefined){
            foreignKey = `${this.obj.name.toLowerCase()}_id`;
        }
        this.obj.relationshipType = "hasMany";
        this.obj.type = "hasMany";
        this.obj.foreignTable = foreignTable;
        this.obj.foreignKey = foreignKey;
        this.obj.isNavigational = true;
        this.obj.nullable = false;
        return this;
    }

    // DB must have a record or exception will be thrown unless set to nullable
    hasOne(foreignTable, foreignKey){
        if(foreignKey === undefined){
            foreignKey = `${this.obj.name.toLowerCase()}_id`;
        }
        this.obj.relationshipType = "hasOne";
        this.obj.type = "hasOne";
        this.obj.foreignTable = foreignTable;
        this.obj.foreignKey = foreignKey;
        this.obj.isNavigational = true;
        this.obj.nullable = false;
        return this;
    }

// will do a inner join with foreignKey 
    //hasManyThrough("Tagging", "tag_id") ----- if foreignKey is not provided use the name of the object_id
    hasManyThrough(foreignTable,  foreignKey ){
        if(foreignKey === undefined){
            foreignKey = `${this.obj.name.toLowerCase()}_id`;
        };
        this.obj.relationshipType = "hasManyThrough";
        this.obj.type = "hasManyThrough";
        this.obj.foreignTable = foreignTable;// if joinKey is undefined then use name of object. 
        this.obj.foreignKey = foreignKey; // Foreign Key table
        this.obj.isNavigational = true;
        return this;
    }

    /**
     * Many-to-many with an IMPLICIT join entity — Entity Framework Core 5+ skip
     * navigations (`HasMany(p => p.Tags).WithMany(t => t.Posts)`).
     *
     * The context synthesizes the join entity (named by the two entity names in
     * alphabetical order, e.g. `PostTag`) with an auto primary key, `belongsTo()`
     * to both sides (`post_id`, `tag_id`, ON DELETE CASCADE) and a unique
     * composite index, so migrations create it and loading / inserting /
     * `collection.add()`/`remove()` go through it. Declaring the navigation on
     * both sides is optional and maps to the same join entity.
     *
     * @param {string} foreignTable  the other entity, e.g. 'Tag'
     * @param {{through?: string, foreignKey?: string, otherKey?: string}} [opts]
     *        through: join entity name; foreignKey: this side's FK column in the
     *        join (default `<this>_id`); otherKey: the other side's (default `<other>_id`).
     *        Self-referencing many-to-many must pass both keys.
     * @example tags(db){ db.manyToMany('Tag'); }          // on Post
     *          posts(db){ db.manyToMany('Post'); }        // on Tag (optional)
     */
    manyToMany(foreignTable, opts = {}){
        if (typeof foreignTable !== 'string' || !foreignTable.trim()) throw new Error('masterrecord: manyToMany(target) requires the target entity name.');
        const owner = this.obj.name;                       // during model build this is the declaring entity's name
        const target = foreignTable.trim();
        const selfRef = owner === target;
        if (selfRef && !(opts.foreignKey && opts.otherKey)) {
            throw new Error(`masterrecord: self-referencing manyToMany('${target}') must pass { foreignKey, otherKey } (EF names them after the navigations, e.g. followers_id / following_id).`);
        }
        const [a, b] = [owner, target].sort();
        this.obj.type = "hasManyThrough";
        this.obj.relationshipType = "hasManyThrough";
        this.obj.isNavigational = true;
        this.obj.implicitJoin = true;
        this.obj.foreignTable = opts.through || `${a}${b}`;              // the join entity
        this.obj.targetTable = target;                                    // the other side
        this.obj.joinForeignKey = opts.foreignKey || `${owner.toLowerCase()}_id`;
        this.obj.joinOtherKey = opts.otherKey || `${target.toLowerCase()}_id`;
        this.obj.foreignKey = this.obj.joinForeignKey;
        return this;
    }

    // will get info
    belongsTo(foreignTable, foreignKey){

        if(foreignKey === undefined){
            foreignKey = `${foreignTable.toLowerCase()}_id`;
        }
        // will use table name to find forien key
        this.obj.type = "integer";
        this.obj.relationshipType = "belongsTo";
        
        this.obj.foreignTable = foreignTable; // this is the table name of the current table if diffrent from the object name
        this.obj.foreignKey = foreignKey; // this is the table name of the joining table
        this.obj.nullable = false; // this means it cannot be null
        return this
    }

    foreignKey(foreignKey){
        this.obj.foreignKey = foreignKey;
        this.obj.nullable = false;
        return this
    }

    /**
     * Referential action for this belongsTo's FOREIGN KEY constraint (EF Core's
     * OnDelete(DeleteBehavior.*)): 'cascade' | 'restrict' | 'setNull' | 'noAction'.
     * Default: CASCADE when cascadeOnDelete is on (the default), otherwise
     * SET NULL for a nullable column or RESTRICT for a required one.
     */
    onDelete(behavior){
        const map = { cascade: 'CASCADE', restrict: 'RESTRICT', setnull: 'SET NULL', 'set null': 'SET NULL', noaction: 'NO ACTION', 'no action': 'NO ACTION' };
        const key = String(behavior || '').toLowerCase();
        if (!map[key]) {
            throw new Error(`masterrecord: onDelete expects 'cascade' | 'restrict' | 'setNull' | 'noAction', got ${JSON.stringify(behavior)}`);
        }
        this.obj.onDelete = map[key];
        this.obj.cascadeOnDelete = map[key] === 'CASCADE';
        return this;
    }

    /**
     * Keep the relationship in the ORM (queries, includes, change tracking) but
     * do NOT create a FOREIGN KEY constraint in the database (EF Core 11's
     * ExcludeForeignKeyFromMigrations). For legacy databases without
     * constraints or data-sync scenarios where constraint order conflicts.
     */
    excludeForeignKeyFromMigrations(){
        this.obj.fkConstraint = false;
        return this;
    }

    foreignTable(foreignTable){
        this.obj.foreignTable = foreignTable;
        this.obj.nullable = false;
        return this
    }

    // ===== Validation Methods =====

    /**
     * Validate that field value is required (not null, undefined, or empty string)
     * @param {string} message - Custom error message
     */
    required(message) {
        if (!this.obj.validators) {
            this.obj.validators = [];
        }
        this.obj.validators.push({
            type: 'required',
            message: message || `${this.obj.name} is required`
        });
        this.obj.nullable = false;
        return this;
    }

    /**
     * Validate email format
     * @param {string} message - Custom error message
     */
    email(message) {
        if (!this.obj.validators) {
            this.obj.validators = [];
        }
        this.obj.validators.push({
            type: 'email',
            pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
            message: message || `${this.obj.name} must be a valid email address`
        });
        return this;
    }

    /**
     * Validate minimum string length
     * @param {number} length - Minimum length
     * @param {string} message - Custom error message
     */
    minLength(length, message) {
        if (!this.obj.validators) {
            this.obj.validators = [];
        }
        this.obj.validators.push({
            type: 'minLength',
            length: length,
            message: message || `${this.obj.name} must be at least ${length} characters`
        });
        return this;
    }

    /**
     * Validate maximum string length
     * @param {number} length - Maximum length
     * @param {string} message - Custom error message
     */
    maxLength(length, message) {
        if (!this.obj.validators) {
            this.obj.validators = [];
        }
        this.obj.validators.push({
            type: 'maxLength',
            length: length,
            message: message || `${this.obj.name} must be at most ${length} characters`
        });
        return this;
    }

    /**
     * Validate against regex pattern
     * @param {RegExp} pattern - Regular expression to match
     * @param {string} message - Custom error message
     */
    pattern(regex, message) {
        if (!this.obj.validators) {
            this.obj.validators = [];
        }
        this.obj.validators.push({
            type: 'pattern',
            pattern: regex,
            message: message || `${this.obj.name} format is invalid`
        });
        return this;
    }

    /**
     * Validate minimum numeric value
     * @param {number} min - Minimum value
     * @param {string} message - Custom error message
     */
    min(minValue, message) {
        if (!this.obj.validators) {
            this.obj.validators = [];
        }
        this.obj.validators.push({
            type: 'min',
            min: minValue,
            message: message || `${this.obj.name} must be at least ${minValue}`
        });
        return this;
    }

    /**
     * Validate maximum numeric value
     * @param {number} max - Maximum value
     * @param {string} message - Custom error message
     */
    max(maxValue, message) {
        if (!this.obj.validators) {
            this.obj.validators = [];
        }
        this.obj.validators.push({
            type: 'max',
            max: maxValue,
            message: message || `${this.obj.name} must be at most ${maxValue}`
        });
        return this;
    }

    /**
     * Custom validation function
     * @param {Function} validatorFn - Function that returns true if valid, false if invalid
     * @param {string} message - Custom error message
     */
    custom(validatorFn, message) {
        if (!this.obj.validators) {
            this.obj.validators = [];
        }
        this.obj.validators.push({
            type: 'custom',
            validator: validatorFn,
            message: message || `${this.obj.name} is invalid`
        });
        return this;
    }
}
export default EntityModel;
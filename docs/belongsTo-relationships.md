# belongsTo Relationships in MasterRecord

## Overview

When you define a `belongsTo` relationship in MasterRecord, the ORM creates **two separate properties** on your model instances:

1. **The foreign key field** (e.g., `document_id`) - the actual database column value
2. **The relationship property** (e.g., `Document`) - for accessing/setting the related object or ID

## How belongsTo Works Internally

### Entity Definition

```javascript
// DocumentChunk entity
DocumentChunk(db) {
  db.integer("id").primary().notNull().autoIncrement();
  db.string("content");
  db.belongsTo("Document", "document_id");  // Creates both Document and document_id properties
}
```

The `belongsTo("Document", "document_id")` call:
- **Does NOT** create a separate `document_id` field definition
- Tells MasterRecord that `document_id` is a foreign key to the `Document` entity
- Creates a relationship property named `Document`

### Model Instance Properties

When you query records or create new instances, **both properties are available**:

```javascript
const chunk = context.DocumentChunk.where("r => r.id == 1").single();

// Both of these work:
console.log(chunk.document_id);  // Accesses the foreign key value (e.g., 5)
console.log(chunk.Document);     // Accesses the relationship (object or ID)
```

## Usage Patterns

### Pattern 1: INSERT Operations (Setting Foreign Keys)

Both the relationship property name and the foreign-key column name work (since **v1.1.3** — before that, only the relationship property reliably tracked the assignment).

```javascript
// Option A — relationship property name (always worked)
const chunk = context.DocumentChunk.new();
chunk.content = "Sample content";
chunk.Document = documentId;
await chunk.save();

// Option B — foreign-key column name (fixed in v1.1.3)
const chunk = context.DocumentChunk.new();
chunk.content = "Sample content";
chunk.document_id = documentId;
await chunk.save();
```

Both paths produce identical state internally — the FK setter aliases to the relationship property's tracking. Pick whichever feels more natural for your call site. Useful when you only have the ID handy and don't want the noise of "set the relationship property" semantics for what is effectively a scalar assignment.

#### Giving the parent as an object

Either property also takes the parent itself (since **v1.51.0** for a new parent):

```javascript
const document = Object.assign(new Document(), { title: 'Report' });
chunk.Document = document;          // or chunk.document_id = document
await context.saveChanges();        // the document first, then the chunk with its key
document.id;                        // set
```

- A new parent is saved whether you `add()` it or not, once for each object, before the rows that point at it. Its own new parents too.
- A saved parent only gives its key. A plain object that has a key and was never added (`insert()` gives such rows) is looked up: it is
  linked when the row is there, and saved when it is not.
- New rows that need each other's keys in a circle are refused: save one without the link, then set it.
- `context.DocumentChunk.insert({...})` never saves a parent: give it a saved one or its key.

### Pattern 2: READ Operations (Accessing Foreign Keys)

When **reading or filtering records**, use the **foreign key field name**:

```javascript
// ✅ CORRECT - Use foreign key for filtering
const chunks = context.DocumentChunk
  .where(`r => r.document_id == ${docId}`)
  .toList();

// ✅ CORRECT - Use foreign key in JavaScript filters
const filtered = allChunks.filter(c => documentIds.includes(c.document_id));

// ✅ CORRECT - Access foreign key value directly
if (chunk.document_id === targetId) {
  // ...
}
```

**Why?** When records are loaded from the database, the raw column data includes `document_id`. The `build` method (entityTrackerModel.js:21-59) creates getters/setters for all non-relationship fields from the database result.

### Pattern 3: UPDATE Operations

For updates, both properties are equivalent (since **v1.1.3**):

```javascript
// Using relationship property
chunk.Document = newDocumentId;

// Using foreign key directly
chunk.document_id = newDocumentId;
```

Both push the same canonical name (`Document`) to `__dirtyFields` and store the value where the engine UPDATE builders read it. Before v1.1.3, `chunk.document_id = newDocumentId` on a loaded entity crashed with `Cannot read properties of undefined (reading 'set')` because the tracker's setter dereferenced `__entity['document_id'].set` — and `__entity` only has the relationship property `Document`, not a separate `document_id` field. That forced users into the `context.db` raw-SQL escape hatch for UPDATE-by-FK.

## Code References

The behavior is implemented in `/Entity/entityTrackerModel.js`:

### Creating Non-Relationship Properties (lines 21-59)

```javascript
for (const [modelField, modelFieldValue] of modelFields) {
    if(!$that._isRelationship(currentEntity[modelField])){
        // Creates getter/setter for document_id (from database column)
        modelClass["__proto__"]["_" + modelField] = modelFieldValue;
        Object.defineProperty(modelClass, modelField, {
            set: function(value) {
                modelClass.__state = "modified";
                modelClass.__dirtyFields.push(modelField);
                this["__proto__"]["_" + modelField] = value;
            },
            get: function() {
                return this["__proto__"]["_" + modelField];
            }
        });
    }
}
```

This loop processes fields from the database result (like `document_id`) and makes them accessible as properties.

### Creating Relationship Properties (lines 89-149)

```javascript
if($that._isRelationship(currentEntity[entityField])){
    // Creates getter/setter for Document (relationship property)
    Object.defineProperty(modelClass, entityField, {
        set: function(value) {
            if(typeof value === "string" || typeof value === "number" ||
               typeof value === "boolean" || typeof value === "bigint") {
                modelClass.__state = "modified";
                modelClass.__dirtyFields.push(entityField);
                modelClass.__context.__track(modelClass);
            }
            this["__proto__"]["_" + entityField] = value;
        },
        get: function() {
            // Complex getter logic for lazy loading, etc.
            return this["__proto__"]["_" + entityField];
        }
    });

    if(currentEntity[entityField].relationshipType === "belongsTo"){
        // Initialize relationship value from database result
        if(currentModel[entityField]){
            modelClass[entityField] = currentModel[entityField];
        }
    }
}
```

This creates the `Document` property for relationship access.

## Real-World Example from bookbag-ce

In `bookbag-ce`, the `UserChat` entity demonstrates this pattern:

```javascript
// Entity definition
UserChat(db) {
  db.integer("id").primary().notNull().autoIncrement();
  db.belongsTo("Chat", "chat_id");  // Only defines relationship, not chat_id field
}

// Controller usage (chatController.js:66)
const messages = context.UserChat
  .where(`r => r.chat_id == ${chatId}`)  // ✅ Uses foreign key for filtering
  .toList();
```

Even though `chat_id` is never explicitly defined as a field, it's accessible because:
1. The database returns `chat_id` as a column
2. `entityTrackerModel.build()` creates properties for all columns from the result
3. The `belongsTo` relationship doesn't prevent the foreign key from being accessible

## Foreign Key Column Type

> Behavior since **v1.1.2**.

The foreign-key column's SQL type is **automatically resolved from the parent entity's primary-key type**. You do not declare a type on the FK; it inherits from the parent.

```javascript
class Run {
    id(db) { db.string().primary(); }   // PK is VARCHAR(255)
    name(db) { db.string(); }
}

class Step {
    id(db) { db.integer().primary().auto(); }
    Run(db) { db.belongsTo('Run').notNullable(); }  // run_id is VARCHAR(255), not INTEGER
}
```

This matters across engines:

| Parent PK type | SQLite `run_id` | MySQL `run_id`    | Postgres `run_id` |
| -------------- | --------------- | ----------------- | ----------------- |
| `string`       | TEXT            | VARCHAR(255)      | VARCHAR(255)      |
| `integer`      | INTEGER         | INTEGER           | INTEGER           |
| `bigint`       | INTEGER         | BIGINT            | BIGINT            |
| `uuid`         | TEXT            | VARCHAR(36)       | UUID              |

Before v1.1.2, every belongsTo FK was declared INTEGER regardless of the parent's PK type. SQLite tolerated the mismatch (dynamic typing), but Postgres and MySQL rejected inserts of string IDs into INTEGER columns. The resolver is order-independent: register child and parent entities in either order via `dbset()`.

## Summary

| Operation | Property to Use | Example |
|-----------|----------------|---------|
| **INSERT** (setting FK) | Relationship property | `chunk.Document = docId` |
| **READ** (accessing FK) | Foreign key field | `chunk.document_id` |
| **FILTER** (where clauses) | Foreign key field | `r.document_id == 5` |
| **UPDATE** (changing FK) | Either (prefer relationship) | `chunk.Document = newId` |

## Key Takeaways

1. **belongsTo creates TWO properties**, not one
2. The **foreign key column** (`document_id`) is automatically available from database results
3. The **relationship property** (`Document`) is created by the ORM for setting relationships
4. **Use the relationship property for INSERT**, foreign key field for READ/FILTER
5. Both properties reference the same underlying foreign key value in the database

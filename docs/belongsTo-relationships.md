# belongsTo Relationships in MasterRecord

## Overview

When you define a `belongsTo` relationship in MasterRecord, the ORM creates **two separate properties** on your model instances:

1. **The foreign key field** (e.g., `document_id`) - the value of the database column
2. **The relationship property** (e.g., `Document`) - for loading the related row, or setting it

## How belongsTo Works Internally

### Entity Definition

```javascript
class DocumentChunk {
    id(db) { db.integer().primary().auto(); }
    content(db) { db.text(); }
    Document(db) { db.belongsTo('Document', 'document_id'); }
}
```

The `belongsTo('Document', 'document_id')` call:
- Tells MasterRecord that the column `document_id` holds the key of a `Document` row
- Creates that column in the table, with a `FOREIGN KEY` constraint. Do **not** declare `document_id` as a field too: creating the table then fails with "duplicate column name"
- Creates a relationship property with the name of the method, here `Document`

Without the second argument the column is the parent's name in lower case plus `_id`: `document_id`.

The column is `NOT NULL`, and deleting the document deletes its chunks. To change that:

```javascript
Document(db) { db.belongsTo('Document').nullable().onDelete('setNull'); }  // or 'restrict', 'noAction', 'cascade'
```

### Model Instance Properties

When you query records or create new instances, **both properties are available**:

```javascript
const chunk = await context.DocumentChunk.where(c => c.id == $$, 1).single();

console.log(chunk.document_id);          // The foreign key value (e.g., 5)

const document = await chunk.Document;   // Loads the document with one query, the first time
console.log(document.title);
```

For a list, load all parents with one query and read them without `await`:

```javascript
const chunks = await context.DocumentChunk.include(c => c.Document).toList();
console.log(chunks[0].Document.title);
```

See [Loading related rows](../readme.md#loading-related-rows) in the readme.

`JSON.stringify(chunk)` and `chunk.toObject()` leave the key out. Add it when you send the row: `{ ...chunk.toObject(), document_id: chunk.document_id }`.

## Usage Patterns

### Pattern 1: INSERT Operations (Setting Foreign Keys)

Both the relationship property name and the foreign-key column name work:

```javascript
// Option A — relationship property name
const chunk = context.DocumentChunk.new();
chunk.content = "Sample content";
chunk.Document = documentId;
await chunk.save();
```

```javascript
// Option B — foreign-key column name
const chunk = context.DocumentChunk.new();
chunk.content = "Sample content";
chunk.document_id = documentId;
await chunk.save();
```

Both do the same.

#### Giving the parent as an object

Either property also takes the parent itself, new or saved:

```javascript
const document = Object.assign(new Document(), { title: 'Report' });
const chunk = context.DocumentChunk.new();
chunk.content = 'Sample content';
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
const chunks = await context.DocumentChunk
  .where(c => c.document_id == $$, docId)
  .toList();

// ✅ CORRECT - Use foreign key in JavaScript filters
const filtered = allChunks.filter(c => documentIds.includes(c.document_id));

// ✅ CORRECT - Access foreign key value directly
if (chunk.document_id === targetId) {
  // ...
}
```

**Why?** `document_id` is the column in the table. `where(c => c.Document == $$, …)` fails with "no such column".

`where()` and `select()` know the column. `orderBy()`, `pluck()`, `join()`, `groupBy()` and `executeUpdate()` take only fields that the model declares, and refuse `document_id`. When you need them, give the relationship the name of the column:

```javascript
class DocumentChunk {
    id(db) { db.integer().primary().auto(); }
    content(db) { db.text(); }
    document_id(db) { db.belongsTo('Document', 'document_id'); }
}
```

Then there is one property, `document_id`: it is the key, or the document itself after `include(c => c.document_id)`.

### Pattern 3: UPDATE Operations

For updates, both properties are equivalent:

```javascript
// Using relationship property
chunk.Document = newDocumentId;

// Using foreign key directly
chunk.document_id = newDocumentId;

await context.saveChanges();
```

Either also takes the parent itself, new or saved, as for a new row: `chunk.Document = newDocument`. A new parent is
saved first. The property you assign last counts. It works on a queried row and on a row you added and saved.

Both mark the relationship as changed under the same name: `chunk.__dirtyFields` lists `Document` in either case.

## Code References

- `parentLinks.js` knows what a row points at: its relations, the parent object or key it was given, and which field of a child links it to
  the row that lists it.
- `insertOrder.js` adds the new parents nobody added, and orders the inserts.
- `Entity/entityTrackerModel.js` defines the properties: `_defineTrackedColumn()` for `document_id` (from the database column) and
  `_defineNavigation()` for `Document`. A queried row and a row that was added and saved get the same ones.

## Example: Messages of a Chat

```javascript
// Entity definition
class UserChat {
    id(db) { db.integer().primary().auto(); }
    Chat(db) { db.belongsTo('Chat', 'chat_id'); }
}

// Controller usage
const messages = await context.UserChat
  .where(m => m.chat_id == $$, chatId)  // ✅ Uses foreign key for filtering
  .toList();
```

`chat_id` is not declared as a field of its own. It is there because `belongsTo` creates the column, and a row that is read from the database gets a property for each of its columns.

## Foreign Key Column Type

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

The order in which you register the child and the parent with `dbset()` does not matter.

## Summary

| Operation | Property to Use | Example |
|-----------|----------------|---------|
| **INSERT** (setting FK) | Either | `chunk.document_id = docId` |
| **READ** (accessing FK) | Foreign key field | `chunk.document_id` |
| **READ** (loading the parent) | Relationship property | `await chunk.Document` |
| **FILTER** (where clauses) | Foreign key field | `c => c.document_id == $$` |
| **UPDATE** (changing FK) | Either | `chunk.document_id = newId` |

## Key Takeaways

1. **belongsTo creates TWO properties**, not one
2. The **foreign key column** (`document_id`) comes with every row, and is the one to filter by
3. The **relationship property** (`Document`) loads the parent: with `await`, or for many rows with `include()`
4. Set **either** one, with a key or with the parent itself
5. Both stand for the same foreign key value in the database


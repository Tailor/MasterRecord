# MasterRecord

[![npm version](https://img.shields.io/npm/v/masterrecord.svg)](https://www.npmjs.com/package/masterrecord)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

> **ESM only.** As of v1.0, MasterRecord is a pure ESM package. Requires **Node.js 22.12+** and a host project with `"type": "module"` in `package.json`. There is no CommonJS build.

**MasterRecord** is a lightweight, code-first ORM for Node.js with a fluent query API, comprehensive migrations, and multi-database support. Build type-safe queries with lambda expressions, manage schema changes with CLI-driven migrations, and work seamlessly across MySQL, PostgreSQL, and SQLite.

## Key Features

🔹 **Multi-Database Support** - MySQL, PostgreSQL, SQLite with consistent API
🔹 **Code-First Design** - Define entities in JavaScript, generate schema automatically
🔹 **Fluent Query API** - Lambda-based queries with parameterized placeholders
🔹 **Active Record Pattern** - Entities with `.save()`, `.delete()`, `.reload()` methods
🔹 **Entity Serialization** - `.toObject()` and `.toJSON()` with circular reference protection
🔹 **Transactions** - `transaction(fn)`, savepoints and isolation levels, the same on every engine
🔹 **Lifecycle Hooks** - `beforeSave`, `afterSave`, `beforeDelete`, `afterDelete` hooks
🔹 **Business Validation** - Built-in validators (required, email, length, pattern, custom)
🔹 **Bulk Operations** - Efficient `bulkCreate`, `bulkUpdate`, `bulkDelete` APIs
🔹 **Full-Text Search** - Portable `.search()` API on top of SQLite FTS5, Postgres `tsvector`, and MySQL `FULLTEXT`
🔹 **Query Result Caching** - Production-grade in-memory and Redis caching with automatic invalidation
🔹 **Migration System** - CLI-driven migrations with rollback support
🔹 **SQL Injection Protection** - Automatic parameterized queries throughout
🔹 **Field Transformers** - Custom serialization/deserialization for complex types
🔹 **Type Validation** - Runtime type checking and coercion
🔹 **Relationship Mapping** - One-to-many, many-to-one, many-to-many support
🔹 **Seed Data** - Built-in seeding with idempotent operations

## Database Support

| Database   | Version      | Features                                          |
|------------|--------------|---------------------------------------------------|
| PostgreSQL | 9.6+ (12+)   | JSONB, UUID, async/await, connection pooling      |
| MySQL      | 5.7+ (8.0+)  | JSON, async/await, connection pooling, AUTO_INCREMENT |
| SQLite     | 3.x          | Embedded, zero-config, file-based, async API wrapper |

## Table of Contents

- [Installation](#installation)
- [Quick Start](#quick-start)
- [Database Configuration](#database-configuration)
- [Entity Definitions](#entity-definitions)
- [Relationships](#relationships)
- [Querying](#querying)
  - [Loading related rows](#loading-related-rows)
  - [Chosen columns, joins and groups](#chosen-columns-joins-and-groups)
- [Full-Text Search](#full-text-search)
- [Entity Serialization](#entity-serialization)
  - [.toObject()](#toobjectoptions)
  - [.toJSON()](#tojson)
- [Entity Instance Methods](#entity-instance-methods)
  - [.delete()](#delete)
  - [.reload()](#reload)
  - [.clone()](#clone)
- [Query Helper Methods](#query-helper-methods)
  - [.first()](#first)
  - [.last()](#last)
  - [.exists()](#exists)
  - [.pluck()](#pluckfieldname)
- [Lifecycle Hooks](#lifecycle-hooks)
- [Field Constraints & Indexes](#field-constraints--indexes)
- [Business Logic Validation](#business-logic-validation)
- [Bulk Operations API](#bulk-operations-api)
  - [bulkCreate()](#bulkcreateentityname-data)
  - [bulkUpdate()](#bulkupdateentityname-updates)
  - [bulkDelete()](#bulkdeleteentityname-ids)
- [Composite Indexes](#composite-indexes)
- [Seed Data](#seed-data)
- [Migrations](#migrations)
- [Advanced Features](#advanced-features)
  - [Query Result Caching](#query-result-caching)
  - [Field Transformers](#field-transformers-advanced)
  - [Table Prefixes](#table-prefixes)
  - [Transactions](#transactions)
  - [Query plans and maintenance](#query-plans-and-maintenance-1480)
  - [Multi-Context Applications](#multi-context-applications)
  - [Raw SQL Queries](#raw-sql-queries)
- [API Reference](#api-reference)
- [Guides](#guides)
- [Examples](#examples)
- [Performance Tips](#performance-tips)
- [Security](#security)
- [Best Practices](#best-practices-critical)

---

## Best Practices (CRITICAL)

### 0. Scope your context per request (not a singleton)

A context is a **unit of work** and must be scoped **per request**, like an Entity Framework `DbContext` — never shared as a process-wide singleton across concurrent requests (which causes lost writes and unbounded memory). Create one per request and `close()` it, or use a `ContextPool` (EF's `AddDbContextPool`) to keep instances warm. For read-only queries, use `.asNoTracking()` so nothing is retained. See **[Change Tracking & Context Lifetime](docs/CHANGE_TRACKING_AND_CONTEXT_LIFETIME.md)** for the full model (`asNoTracking` / `asTracking` / `setQueryTrackingBehavior` / `clearChangeTracker` / `reset` / `close` / `ContextPool`).

### 1. Creating Entity Instances

Use `context.Entity.new()` for a new row:

```javascript
const task = db.QaTask.new();
task.name = 'My Task';
task.status = 'active';
await db.saveChanges();     // .new() has added it already
```

`add()` takes an instance of the class or a plain object, and saves the same row:

```javascript
const task = new QaTask();
task.name = 'My Task';
db.QaTask.add(task);        // without add() a `new QaTask()` is never saved
await db.saveChanges();
```

Prefer `.new()`. In the class every field is a method that describes its column, so on a `new QaTask()` a field you have not set reads as
that method, and `JSON.stringify()` throws. On a `.new()` row it reads `undefined`.

### 2. Saving Changes - ALWAYS use `await`

**ALWAYS** use `await` when calling `saveChanges()`:

```javascript
// ✅ CORRECT - Waits for database write to complete
await this._qaContext.saveChanges();

// ❌ WRONG - Returns immediately without waiting for database write
this._qaContext.saveChanges();  // Promise never completes!
```

**Why?**
- `saveChanges()` is **async** and returns a Promise
- Without `await`, code continues before database write completes
- Causes **data loss** - appears successful but nothing saves to database
- Results in "phantom saves" - data in memory but not persisted

**Symptoms of missing `await`:**
- API returns success but data not in database
- Queries after save return old/missing data
- Intermittent save failures
- Race conditions

**Repository Pattern - Make Methods Async:**
```javascript
// ✅ CORRECT - Async method with await
async create(entity) {
    this._qaContext.Entity.add(entity);
    await this._qaContext.saveChanges();
    return entity;
}

// ❌ WRONG - Synchronous method calling async saveChanges
create(entity) {
    this._qaContext.Entity.add(entity);
    this._qaContext.saveChanges();  // No await - returns before save completes!
    return entity;  // Returns entity with undefined ID
}
```

### 3. Quick Reference Card

```javascript
// Entity Creation
✅ const user = db.User.new();           // CORRECT
⚠️ const user = new User();              // needs db.User.add(user), and an unset field reads as a function

// Saving Data
✅ await db.saveChanges();               // CORRECT - waits for completion
❌ db.saveChanges();                     // WRONG - fire and forget

// Repository Methods
✅ async create(entity) {                // CORRECT - async method
      await db.saveChanges();
   }
❌ create(entity) {                      // WRONG - sync method
      db.saveChanges();                  // No await!
   }

// Querying (all require await)
✅ const users = await db.User.toList();  // CORRECT
✅ const user = await db.User.findById(1); // CORRECT
❌ const users = db.User.toList();         // WRONG - returns Promise
```

---

## Installation

```bash
# Global installation (recommended for CLI)
npm install -g masterrecord

# Local installation
npm install masterrecord

# With specific database drivers
npm install masterrecord pg           # PostgreSQL
npm install masterrecord mysql2       # MySQL
npm install masterrecord better-sqlite3  # SQLite
```

### Dependencies

MasterRecord includes the following database drivers by default:
- `pg@^8.22.0` - PostgreSQL (async)
- `mysql2@^3.25.0` - MySQL (async with connection pooling)
- `better-sqlite3@>=12.6.2 <14` - SQLite (async API wrapper for consistency; an app-pinned 12.x is shared)

### npm install-script note (native SQLite build)

How `better-sqlite3` gets its native binary depends on its major version and your npm:

| | npm 10 / 11 (Node 20–24) | npm 12 |
|---|---|---|
| **13.x** (what a fresh install gets) | runs `node-gyp rebuild` — needs `python3`, `make` and `g++` in the build image | script blocked by default; the bundled prebuilt binary is used — nothing to approve |
| **12.x** (if your app pins it) | runs its install script, which downloads a prebuilt binary — no compiler needed | script blocked by default — **approve it**, or SQLite fails with "Could not locate the bindings file" |

npm 11 runs dependency install scripts but lists them with a notice; npm 12 blocks
them unless your `package.json` `allowScripts` allows them. Record the decision once:

```bash
npm install-scripts deny better-sqlite3      # on 13.x: the bundled binary is enough
npm install-scripts approve better-sqlite3   # on 12.x, or on a platform with no prebuilt binary
```

Either command writes `allowScripts` into your `package.json`; commit it. On a slim
Docker or Nixpacks image with npm 10/11 and no Python, pin `better-sqlite3@^12.6.2`
in your app — masterrecord accepts `>=12.6.2 <14` and shares your copy, so nothing
compiles. If you only use MySQL or Postgres, you can drop `better-sqlite3` entirely and
this doesn't apply.

## Two Patterns: Entity Framework & Active Record

MasterRecord supports **both** ORM patterns - choose what feels natural:

### Active Record Style (Recommended for beginners)
```javascript
// Entity saves itself
const user = await db.User.findById(1);
user.name = 'Updated';
await user.save();  // ✅ Entity knows how to save
```

### Entity Framework Style (Efficient for batch operations)
```javascript
// Context saves all tracked entities
const user = await db.User.findById(1);
user.name = 'Updated';
await db.saveChanges();  // ✅ Batch save
```

**Read more:** [Active Record Pattern Guide](./docs/ACTIVE_RECORD_PATTERN.md) | [Detached Entities Guide](./docs/DETACHED_ENTITIES_GUIDE.md)

---

## Quick Start

### 1. Create a Context

```javascript
// app/models/AppContext.js
// Name the file after the context class so the `masterrecord` migration CLI can
// resolve it: `masterrecord enable-migrations AppContext` looks for *AppContext.js.
import context from 'masterrecord/context';
import User from './User.js';
import Post from './Post.js';

class AppContext extends context {
    constructor() {
        super();

        // Configure database connection
        this.env({
            type: 'postgres',  // or 'mysql', 'sqlite'
            host: 'localhost',
            port: 5432,
            database: 'myapp',
            user: 'postgres',
            password: 'password'
        });

        // Register entities
        this.dbset(User);
        this.dbset(Post);
    }
}

export default AppContext;
```

### 2. Define Entities

```javascript
// app/models/User.js
// Each field is a METHOD that receives the schema builder (db).
class User {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().notNullable(); }
    email(db) { db.string().notNullable().unique(); }
    age(db) { db.integer(); }              // nullable by default
    created_at(db) { db.datetime(); }
}

export default User;
```

### 3. Run Migrations

```bash
# Enable migrations (one-time setup)
masterrecord enable-migrations AppContext

# Create initial migration
masterrecord add-migration InitialCreate AppContext

# Apply migrations
masterrecord update-database AppContext
```

### 4. Query Your Data

```javascript
import AppContext from './app/models/AppContext.js';
const db = new AppContext();

// Create (Active Record style)
const user = db.User.new();
user.name = 'Alice';
user.email = 'alice@example.com';
user.age = 28;
await user.save();  // Entity saves itself!

// Read with parameterized query
const alice = await db.User
    .where(u => u.email == $$, 'alice@example.com')
    .single();

// Update (Active Record style)
alice.age = 29;
await alice.save();  // Entity saves itself!

// Delete
db.remove(alice);
await db.saveChanges();
```

## Database Configuration

### PostgreSQL (Async)

```javascript
class AppContext extends context {
    constructor() {
        super();

        this.env({
            type: 'postgres',
            host: 'localhost',
            port: 5432,
            database: 'myapp',
            user: 'postgres',
            password: 'password',
            max: 20,  // Connection pool size
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 2000
        });

        this.dbset(User);
    }
}

// Usage requires await
const db = new AppContext();
await db.saveChanges();  // PostgreSQL is async
```

### MySQL (Async with Connection Pooling)

```javascript
class AppContext extends context {
    constructor() {
        super();

        this.env({
            type: 'mysql',
            host: 'localhost',
            port: 3306,
            database: 'myapp',
            user: 'root',
            password: 'password',
            connectionLimit: 10  // Connection pool size (optional)
        });

        this.dbset(User);
    }
}

// Usage requires await (async like PostgreSQL)
const db = new AppContext();
await db.saveChanges();  // MySQL now uses async/await
```

Without TLS, a user with a password needs `serverPublicKey` or `allowPublicKeyRetrieval` (1.54.1), see
[MySQL without TLS](./docs/SECURITY.md#mysql-without-tls).

### SQLite (Async API)

```javascript
class AppContext extends context {
    constructor() {
        super();

        this.env({
            type: 'sqlite',
            connection: './data/myapp.db'  // File path
        });

        this.dbset(User);
    }
}

// Usage requires await for consistency across databases
const db = new AppContext();
await db.saveChanges();  // SQLite now has async API wrapper
```

### Environment Files

Store configurations in JSON files **keyed by the context class name** (so one file
can hold settings for multiple contexts):

```json
// config/environments/env.development.json
{
    "AppContext": {
        "type": "postgres",
        "host": "localhost",
        "port": 5432,
        "database": "myapp_dev",
        "user": "postgres",
        "password": "dev_password"
    }
}
```

```javascript
// Load environment file
class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');  // Loads env.<NODE_ENV>.json
        this.dbset(User);
    }
}
```

```bash
# Set environment
export NODE_ENV=development
node app.js
```

## Entity Definitions

### Basic Entity

Each field is a method on the class that receives the schema builder (`db`) and
chains type + modifiers:

```javascript
class User {
    // Primary key with auto-increment
    id(db) { db.integer().primary().auto(); }

    // Required string field
    name(db) { db.string().notNullable(); }

    // Optional field with a default value
    status(db) { db.string().default('active'); }

    // Unique constraint
    email(db) { db.string().unique(); }

    // Timestamp (stored as TEXT on every engine; write an epoch-millis or ISO
    // string in app code or a beforeSave hook)
    created_at(db) { db.datetime(); }
}
```

> **Note:** fields are *methods*, not assigned object literals. MasterRecord reads
> the class's prototype methods to build the schema; plain `this.x = {...}`
> properties in the constructor are ignored.

### Field Types

| MasterRecord Type | PostgreSQL    | MySQL         | SQLite    |
|-------------------|---------------|---------------|-----------|
| `integer`         | INTEGER       | INT           | INTEGER   |
| `bigint`          | BIGINT        | BIGINT        | INTEGER   |
| `string`          | VARCHAR(255)  | VARCHAR(255)  | TEXT      |
| `text`            | TEXT          | TEXT          | TEXT      |
| `mediumtext`      | TEXT          | MEDIUMTEXT    | TEXT      |
| `longtext`        | TEXT          | LONGTEXT      | TEXT      |
| `float`           | DOUBLE PRECISION | DOUBLE     | REAL      |
| `decimal`         | DECIMAL       | DECIMAL(38,10) | REAL     |
| `decimal(12, 2)`  | DECIMAL(12,2) | DECIMAL(12,2) | REAL      |
| `boolean`         | BOOLEAN       | TINYINT       | INTEGER   |
| `date`            | TEXT          | TEXT          | TEXT      |
| `time`            | TEXT          | TEXT          | TEXT      |
| `datetime`        | TEXT          | TEXT          | TEXT      |
| `timestamp`       | TEXT          | TEXT          | TEXT      |
| `json`            | JSON          | JSON          | TEXT      |
| `type('jsonb')`   | JSONB         | JSON          | TEXT      |
| `uuid`            | UUID          | VARCHAR(36)   | TEXT      |
| `binary`          | BYTEA         | BLOB          | BLOB      |

`string(n)` is `VARCHAR(n)` on PostgreSQL and MySQL. `decimal(12, 2)` has twelve digits, of which two are decimals (1.61.0). SQLite's `REAL` is not exact: store money as whole cents in an `integer` when your app runs there too.

A `json()` column takes text: write `JSON.stringify(value)`. Reading gives the object on PostgreSQL and MySQL, and the text on SQLite. A [transformer](#field-transformers-advanced) makes it an object on all three.
`owned()` takes and gives an object.

> **Temporal types are TEXT everywhere.** `date`, `time`, `datetime`, and
> `timestamp` are stored as `TEXT` on **all three engines** (not native
> `DATE`/`TIME`/`TIMESTAMP`/`DATETIME`) so the same model runs unchanged across
> SQLite, MySQL, and PostgreSQL. Write epoch-millis or ISO-8601 strings — a
> native temporal column would reject those values at INSERT. Set them in app
> code or a `beforeSave` hook rather than via a DB-side `CURRENT_TIMESTAMP`
> default. A `Date` object is stored as its UTC text (`date.toISOString()`).

### Relationships

Relationships are declared with the `hasMany` / `hasOne` / `belongsTo` builder
methods. `belongsTo('User')` automatically creates the `user_id` foreign-key column, so do not declare that column a second time. A second
argument gives it another name: `belongsTo('User', 'owner_id')`. `belongsTo()` and `hasOne()` are required until you add `.nullable()`.

```javascript
class User {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }

    // One-to-many: User has many Posts (foreign key inferred as user_id on Post)
    Posts(db) { db.hasMany('Post'); }
}

class Post {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(); }

    // Many-to-one: Post belongs to a User (creates the user_id column)
    User(db) { db.belongsTo('User'); }
}
```

A new row can be given its parent as a key or as an object, on the navigation or on the foreign key. A parent that is new too is
saved first, with or without an `add()` of its own:

```javascript
const user = Object.assign(new User(), { name: 'Alice' });
db.Post.add(Object.assign(new Post(), { title: 'First', User: user }));      // or user_id: user
db.Post.add(Object.assign(new Post(), { title: 'Second', User: user }));
await db.saveChanges();     // one user, two posts with its key; user.id is set
```

A saved row takes another parent the same way: `post.User = otherUser` or `post.user_id = otherUser.id`, then `saveChanges()`.
What you assign last counts.

A new row can bring its children in a list. They get its key, whatever the child's `belongsTo` is called:

```javascript
db.User.add(Object.assign(new User(), { name: 'Bob', Posts: [{ title: 'Hello' }] }));
await db.saveChanges();
```

With two lists of one table, name the foreign key of each: `Sent(db) { db.hasMany('Message', 'sender_id'); }` and
`Received(db) { db.hasMany('Message', 'receiver_id'); }`.

`insert()` writes only its own row: give it a saved parent or its key.

### Field Transformers

Store complex JavaScript types in simple database columns:

Use `.set(fn)` to transform a value on its way **into** the database and `.get(fn)`
to transform it on the way **out**:

```javascript
class User {
    id(db) { db.integer().primary().auto(); }

    // Store arrays as JSON strings transparently
    tags(db) {
        db.string()
          .set((value) => (Array.isArray(value) ? JSON.stringify(value) : value))
          .get((value) => (value ? JSON.parse(value) : []));
    }
}

// Usage is natural
const user = db.User.new();
user.tags = ['admin', 'moderator'];  // Assign array
await db.saveChanges();  // Stored as '["admin","moderator"]'

const loaded = await db.User.findById(user.id);
console.log(loaded.tags);  // ['admin', 'moderator'] - JavaScript array!
```

`.set(fn)` runs once for each value, for a new row and for a change alike, whether the column is nullable or not:

- a value you give, `null` included, goes through it;
- a new row's missing value takes the column's default first, and the setter gets that;
- with no default, a nullable column nobody wrote stays `NULL` and the setter is not called. A `notNullable()` column's
  setter is called with `undefined` and may supply the value: `db.set((v) => v || Date.now())`.

`insert()`, `add()` and `.new()` run it. `upsert()`, `executeUpdate()` and `bulkUpdate()` write values as given.

## Querying

### Basic Queries

```javascript
// Find all (requires await)
const users = await db.User.toList();

// Find by primary key (requires await)
const user = await db.User.findById(123);

// Find single with where clause (requires await)
const alice = await db.User
    .where(u => u.email == $$, 'alice@example.com')
    .single();

// Find multiple with conditions (requires await)
const adults = await db.User
    .where(u => u.age >= $$, 18)
    .toList();
```

### Parameterized Queries

**Always use `$$` placeholders** for SQL injection protection:

```javascript
// Single parameter (requires await)
const user = await db.User.where(u => u.id == $$, 123).single();

// Multiple parameters (requires await)
const results = await db.User
    .where(u => u.age > $$ && u.status == $$, 25, 'active')
    .toList();

// Single $ for OR conditions (requires await)
const results = await db.User
    .where(u => u.status == $ || u.status == null, 'active')
    .toList();
```

### IN Clauses

```javascript
// Array parameter with .includes() (requires await)
const ids = [1, 2, 3, 4, 5];
const users = await db.User
    .where(u => $$.includes(u.id), ids)
    .toList();

// Generated SQL: WHERE id IN ($1, $2, $3, $4, $5)
// PostgreSQL parameters: [1, 2, 3, 4, 5]

// Alternative .any() syntax (requires await)
const users = await db.User
    .where(u => u.id.any($$), [1, 2, 3])
    .toList();

// Comma-separated strings (auto-splits) (requires await)
const users = await db.User
    .where(u => u.id.any($$), "1,2,3,4,5")
    .toList();
```

### Query Chaining

```javascript
let query = db.User;

// Build query dynamically
if (searchTerm) {
    query = query.where(u => u.name.like($$), `%${searchTerm}%`);
}

if (minAge) {
    query = query.where(u => u.age >= $$, minAge);
}

// A query can be asked more than once, and keeps its conditions (1.56.0)
const total = await query.count();

// Add sorting and pagination (requires await)
const users = await query
    .orderBy(u => u.created_at)
    .skip(offset)
    .take(limit)
    .toList();
```

Every clause gives a new query. Ask one before you start the next from the same variable: see [Using a query more than once](./docs/METHODS_REFERENCE.md#using-a-query-more-than-once).

### Ordering

```javascript
// Ascending (requires await)
const users = await db.User
    .orderBy(u => u.name)
    .toList();

// Descending (requires await)
const users = await db.User
    .orderByDescending(u => u.created_at)
    .toList();

// More than one column
const users = await db.User
    .orderBy(u => u.role)
    .thenByDescending(u => u.created_at)
    .toList();
```

### Pagination

`.toList()` returns **all** matching rows — there is no implicit row limit (it
mirrors EF/LINQ `ToList()`). Use `.take(n)` to cap results and `.skip(n)` to
offset; a bare `.skip(n)` with no `.take()` pages to the end of the result set.

```javascript
// Skip 20, take 10 (requires await)
const users = await db.User
    .orderBy(u => u.id)
    .skip(20)
    .take(10)
    .toList();

// Page-based pagination (requires await)
const page = 2;
const pageSize = 10;
const users = await db.User
    .skip(page * pageSize)
    .take(pageSize)
    .toList();

// Everything after an offset (no upper bound)
const rest = await db.User.orderBy(u => u.id).skip(100).toList();

// Every row (no limit)
const everyone = await db.User.toList();
```

### Counting

```javascript
// Count all (requires await)
const total = await db.User.count();

// Count with conditions (requires await)
const activeCount = await db.User
    .where(u => u.status == $$, 'active')
    .count();
```

### Complex Queries

```javascript
// Multiple conditions with OR (requires await)
const results = await db.User
    .where(u => (u.status == 'active' || u.status == 'pending') && u.age >= $$, 18)
    .orderBy(u => u.name)
    .toList();

// Groups nest to any depth, and ! negates a comparison or a whole group (1.46.0)
const due = await db.Job
    .where(j => j.overdue == 1 || (j.sent == 0 && (j.reason == null || !j.reason.any($$)) && !(j.paused == 1 || j.tries > $$)), ['waiting'], 5)
    .toList();

// Nullable checks (requires await)
const usersWithoutEmail = await db.User
    .where(u => u.email == null)
    .toList();

// LIKE queries (requires await)
const matching = await db.User
    .where(u => u.name.like($$), '%john%')
    .toList();
```

### Loading related rows

A relation loads when you read it (`await author.Posts`), one query for each row. For a list, load them together:

```javascript
const authors = await db.Author.include(a => a.Posts).toList();     // two queries, however many authors there are
authors[0].Posts;                                                   // an array: no await

const withTags = await db.Author
    .include(a => a.Posts)
    .thenInclude(p => p.Tags)       // the next level
    .include(a => a.Profile)        // another relation of the author
    .toList();
```

`include()` takes the relation and nothing else: a condition in it throws. `take()` and `skip()` count the authors, not their posts.

### Chosen columns, joins and groups

These read plain objects, which are not tracked:

```javascript
// Some columns, under names you choose; of a text column also its start or its length (1.47.0)
const cards = await db.Post
    .where(p => p.likes > $$, 0)
    .orderByDescending(p => p.likes)
    .take(20)
    .pick('p => p.id', { name: 'p => p.title', preview: 'p => p.body.slice(0, 300)', size: 'p => p.body.length' })
    .toList();

// Two tables; leftJoin() keeps rows without a match
const rows = await db.Post
    .join(db.Author, p => p.Author, a => a.id)
    .where(p => p.likes >= $$, 3)
    .orderBy(p => p.title)
    .pick(p => p.title, { author: a => a.name })
    .toList();

// One value, or one row for each group
const likes = await db.Post.where(p => p.author_id == $$, 1).sum('likes');      // also avg, min, max, countDistinct
const perAuthor = await db.Post
    .groupBy(p => p.Author)
    .aggregate({ posts: 'count', likes: ['sum', 'likes'] }, { having: { posts: ['>', 1] }, orderBy: [['posts', 'desc']] });

// Rows that match another query
const byAnn = await db.Post
    .where(p => p.author_id.any($$), db.Author.where(a => a.name == $$, 'Ann').select(a => a.id))
    .toList();
```

`Author` is here the relation `Author(db) { db.belongsTo('Author', 'author_id'); }`. `join()`, `groupBy()`, `countDistinct()` and `pick()` know its key by the
name of the relation, `where()` and the rows by the name of the column, see [Names of a foreign key](./docs/METHODS_REFERENCE.md#names-of-a-foreign-key). Every method and option is in the [methods reference](./docs/METHODS_REFERENCE.md).

## Full-Text Search

Portable full-text search that runs on each engine's native FTS implementation: FTS5 on SQLite, `tsvector` + GIN on PostgreSQL, `FULLTEXT INDEX` on MySQL. Use it when `LIKE` isn't enough — when you want stemming, tokenization, multi-word queries, and ranking.

### Set up the index in a migration

```javascript
import masterrecord from 'masterrecord';

class AddMemoryDocFts extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.createTable(table.MemoryDoc);
        await this.createFullTextIndex({
            tableName: 'MemoryDoc',
            columns: ['title', 'body'],
        });
    }

    async down(table) {
        await this.init(table);
        await this.dropFullTextIndex({ tableName: 'MemoryDoc' });
        await this.dropTable(table.MemoryDoc);
    }
}

export default AddMemoryDocFts;
```

### Query

```javascript
const docs = await db.MemoryDoc
    .search({ in: ['title', 'body'], query: 'auth login' })
    .where(d => d.workspace_id == $$, workspaceId)
    .take(10)
    .toList();

// Each row has a __rank field; default ordering is rank descending.
for (const d of docs) console.log(d.__rank, d.title);
```

A table that already held rows when the index was made: `await this.rebuildFullTextIndex({ tableName: 'MemoryDoc',
columns: ['title', 'body'] })` indexes them (SQLite FTS5 `rebuild`; PostgreSQL recomputes the tsvector; MySQL no-op,
1.43.0).

`in` may name some of the columns of the index: `in: ['title']` finds nothing by the words of the body (1.56.0). MySQL needs
[an index for each choice of columns](./docs/FULL_TEXT_SEARCH.md#searching-some-of-the-columns).

A search box: `.search({ in: ['title', 'body'], query: typed, prefix: true })` finds words by how they begin, the same on
every engine (1.52.0; on PostgreSQL make the index with `config: 'simple'`).

`.search()` composes with `.where()`, `.take()`, `.skip()`, `.orderBy()`, `.count()`, the aggregates, `.executeUpdate()` and `.executeDelete()`. Engine-specific query syntax (FTS5's `NEAR` / prefix, Postgres `to_tsquery` operators, MySQL boolean mode), ranking semantics, and engine caveats are documented in [docs/FULL_TEXT_SEARCH.md](./docs/FULL_TEXT_SEARCH.md).

## Migrations

### CLI Commands

```bash
# Enable migrations (one-time per context)
masterrecord enable-migrations AppContext

# Create a migration
masterrecord add-migration MigrationName AppContext

# Apply migrations
masterrecord update-database AppContext

# Undo the latest migration
masterrecord update-database-down AppContext

# Which migrations were applied, and which wait
masterrecord migrations-status AppContext

# The SQL of the waiting migrations, without running it
masterrecord script AppContext -o changes.sql

# Take the latest migration back out of the project
masterrecord remove-migration AppContext

# Multi-context commands
masterrecord enable-migrations-all          # Enable for all contexts
masterrecord add-migration-all Init         # Create migration for all
masterrecord update-database-all            # Apply all pending migrations
```

Every command, its options and its limits: [Migrations guide](./docs/MIGRATIONS_GUIDE.md#migration-commands). An application can do the same with
[`ctx.database.migrate()`](./docs/MIGRATIONS_GUIDE.md#from-code).

### Migration File Structure

```javascript
// db/migrations/1700000000000_CreateUser_migration.js
import masterrecord from 'masterrecord';

class CreateUser extends masterrecord.schema {
    constructor(context) {
        super(context);
    }

    // IMPORTANT: Migrations must be async
    async up(table) {
        await this.init(table);

        // Create table
        await this.createTable(table.User);

        // Seed initial data
        await this.seed('User', {
            name: 'Admin',
            email: 'admin@example.com',
            role: 'admin'
        });
    }

    async down(table) {
        await this.init(table);

        // Rollback
        await this.dropTable(table.User);
    }
}

export default CreateUser;
```

### Migration Operations

```javascript
class MyMigration extends masterrecord.schema {
    async up(table) {
        await this.init(table);

        await this.createTable(table.User);

        // Without nullable: true the column is NOT NULL
        await this.addColumn({ tableName: 'User', name: 'phone', type: 'string', nullable: true });

        await this.alterColumn({
            tableName: 'User',
            table: { name: 'age', type: 'integer', nullable: false, default: 0 }
        });

        await this.renameColumn({ tableName: 'User', name: 'old_name', newName: 'new_name' });
        await this.dropColumn({ tableName: 'User', name: 'deprecated_field' });
        await this.dropTable(table.OldTable);
    }

    async down(table) {
        await this.init(table);
        // Reverse operations
    }
}

export default MyMigration;
```

### Seed Data

```javascript
import masterrecord from 'masterrecord';

class SeedUsers extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.createTable(table.User);

        // Single record
        await this.seed('User', {
            name: 'Admin',
            email: 'admin@example.com'
        });

        // Multiple records (efficient bulk insert)
        await this.bulkSeed('User', [
            { name: 'Alice', email: 'alice@example.com', age: 25 },
            { name: 'Bob', email: 'bob@example.com', age: 30 },
            { name: 'Charlie', email: 'charlie@example.com', age: 35 }
        ]);
    }

    async down(table) {
        await this.init(table);
        await this.dropTable(table.User);
    }
}

export default SeedUsers;
```

**Seed data is idempotent** - re-running migrations won't create duplicates:
- SQLite: `INSERT OR IGNORE`
- MySQL: `INSERT IGNORE`
- PostgreSQL: `INSERT ... ON CONFLICT DO NOTHING`

## Advanced Features

### Type Validation

MasterRecord validates and coerces field types at runtime:

```javascript
const user = db.User.new();
user.age = "25";  // String assigned to integer field
await db.saveChanges();
// ⚠️  Console: Auto-converting string "25" to integer 25

user.age = "invalid";
await db.saveChanges();
// ❌ Error: … Type mismatch for User.age: Expected integer, got string "invalid" which cannot be converted to a number
```

### Field Transformers (Advanced)

```javascript
class Post {
    id(db) { db.integer().primary().auto(); }

    // Store array as JSON in a TEXT column
    tags(db) {
        db.string()
          .set((v) => (Array.isArray(v) ? JSON.stringify(v) : v))
          .get((v) => (v ? JSON.parse(v) : []));
    }

    // JSON column (JSON on PostgreSQL and MySQL, TEXT on SQLite)
    metadata(db) {
        db.json()
          .set((v) => JSON.stringify(v || {}))
          .get((v) => (typeof v === 'string' ? JSON.parse(v) : v));
    }
}
```

### Table Prefixes

Useful for multi-tenant applications or plugin systems:

```javascript
class AppContext extends context {
    constructor() {
        super();

        this.tablePrefix = 'myapp_';  // Set before dbset()
        this.env('config/environments');

        this.dbset(User);  // Creates table: myapp_User
        this.dbset(Post);  // Creates table: myapp_Post
    }
}
```

A set has the name of its table: `db.myapp_User`. Relations keep the names of the classes: `db.belongsTo('User')`.

### Transactions

One `saveChanges()` is a transaction by itself. For more than one step, use `transaction(fn)`. It works the same on SQLite, PostgreSQL and MySQL:

```javascript
const orderId = await db.transaction(async () => {
    const order = db.Order.new();
    order.total = 100;
    await db.saveChanges();                                        // order.id is set, nothing is permanent yet
    await db.OrderLine.insert({ order_id: order.id, sku: 'A1' });
    await db.Stock.where(s => s.sku == $$, 'A1').executeUpdate({ left: { decrement: 1 } });
    return order.id;
});     // commits; if the function throws, everything in it is undone and the error is yours
```

Without a function: `await db.beginTransaction()`, then `await db.commit()` or `await db.rollback()`. A context that closes before either is rolled back. Inside a transaction,
`createSavepoint(name)` marks a point. `rollbackToSavepoint(name)` undoes what came after it, `releaseSavepoint(name)` keeps it; both end the savepoint.

### Transaction options: isolation and SQLite's write lock (1.42.0)

```javascript
// One snapshot for every read inside (PostgreSQL BEGIN ISOLATION LEVEL; MySQL SET TRANSACTION ISOLATION LEVEL).
await db.transaction(async () => { /* reads that must agree */ }, { isolation: 'repeatable read' });

// SQLite: take the write lock at BEGIN (BEGIN IMMEDIATE), so a second writer waits at the start, never halfway.
await fileDb.transaction(async () => { /* read, decide, write */ }, { lock: 'immediate' });
```

| Option | PostgreSQL | MySQL | SQLite |
|---|---|---|---|
| `isolation: 'read committed' \| 'repeatable read' \| 'serializable'` | `BEGIN ISOLATION LEVEL …` | `SET TRANSACTION ISOLATION LEVEL …` on the transaction's connection, this transaction only | accepted: always serializable |
| `lock: 'deferred' \| 'immediate' \| 'exclusive'` | throws (rows lock as they are written) | throws | `BEGIN` / `BEGIN IMMEDIATE` / `BEGIN EXCLUSIVE` |

`beginTransaction(options)` takes the same. Unknown keys and values throw before anything starts.

### Several contexts in one transaction (1.45.0)

Contexts made from the same settings share one connection, so a transaction of one is the transaction of all of them:

```javascript
await orders.transaction(async () => {
    await orders.Order.insert(order);
    await audit.AuditEvent.insert(event);       // another context: same transaction, undone with it
    await stock.transaction(async () => { … }); // a savepoint: its rollback undoes only its own work
});
```

Only code called from the function joins. Beside it, another request's reads take a connection of their own and see only
committed rows (1.49.0), and its writes wait for the transaction to end. A
write the function starts without awaiting joins too, and the commit waits for it. Contexts on different databases have
separate transactions. `beginTransaction()` without a function does not let other contexts join: use `transaction(fn)`.

The same rule holds when two callers share one context (1.54.0): what one of them saves beside the other's `transaction(fn)` waits for it and is saved
in a transaction of its own, and `ctx.inTransaction` is `false` for it. Do not wait in the function for such a save: it waits for the function. Rows that
were pending when `transaction()` was called are part of it.

### The database's clock (1.45.0)

```javascript
const now = await db.database.now();   // milliseconds, the server's clock: the same for every host
const mine = await db.Lease.where('l => l.id == $$ && l.until <= $$', 1, now).executeUpdate({ owner, until: now + 60000 });
```

### Binary columns (1.42.0)

A `binary()` column takes a `Buffer` or `Uint8Array` in `insert()`, `add()` + `saveChanges()`, `upsert()` and
`executeUpdate()`, and reads back as a `Buffer` on every engine. Bytes are a `$$` value too, so a compare-and-set works:

```javascript
const changed = await db.File.where('f => f.path == $$ && f.bytes == $$', path, before).executeUpdate({ bytes: after });
// The size and the first MiB, without reading the rest of the value:
const head = await db.File.where('f => f.path == $$', path).byteSlice('bytes', { length: 1048576 });   // { size, bytes } | null
```

### Deleting a SQLite file (1.42.0)

A SQLite connection stays pooled after the last context closes (`MR_POOL_IDLE_MS`). It is reused only while its path
still names the same file, so a file deleted and created again at the same path gets a new connection (before 1.42 the
first write failed "attempt to write a readonly database" for up to a minute). `await context.closeDatabase(file)` closes
a file's pooled connection at once; it throws while a context is still open on the file.

### Locks, transaction state and test faults (1.43.0)

```javascript
await db.transaction(async () => {
    // First, before anything is read. PostgreSQL LOCK TABLE … IN SHARE ROW EXCLUSIVE MODE; SQLite: the write lock now; MySQL throws.
    await db.database.lockTable(['Proof', 'ProofVersion'], { mode: 'share row exclusive' });
    // …
});

other.inTransaction;            // false: other did not begin it
other.connectionInTransaction;  // true when this code was called from inside another context's transaction(fn), so other joins it

// Tests: the next ADD COLUMN on T runs and then fails, as a lost acknowledgement would.
const fault = db.injectFault({ op: 'addColumn', table: 'T', when: 'after', error: { message: 'lost', code: 'ETIMEDOUT' } });
db.injectFault({ op: 'write', times: Infinity, error: 'must not write' });   // every write fails until clearFaults()
db.clearFaults();
```

**`lockTable()` on SQLite** waits while another process has the write lock, up to the connection's `timeout` (a setting
beside `connection`, in milliseconds; 5000 without it). After that it fails with `SQLITE_BUSY`.

It can only wait when nothing was read in the transaction before it. SQLite does not wait for the write lock in a
transaction that has read: `lockTable()` then fails with `SQLITE_BUSY` at once, whatever the `timeout`. When you must read
first, or are not sure, take the lock at the start. That always waits, up to the same `timeout`:

```javascript
await fileDb.transaction(async () => { /* read, decide, write */ }, { lock: 'immediate' });   // SQLite only
```

### Query plans and maintenance (1.48.0)

```javascript
// How the database runs each read the function sends, so a test can prove that an index is used
const plans = await db.database.explain(() => db.Post.where(p => p.author_id == $$, 1).toList());
plans[0].plan;                                      // the plan, in the engine's own words; also .sql and .params

await db.database.analyze('Post');                  // refresh the planner's statistics after a large load
await db.database.size();                           // bytes on disk
await db.database.pragma('journal_mode', 'WAL');    // SQLite only: read or set a pragma
await db.database.backup('/backups/cards.sqlite3'); // SQLite only: a safe copy while the database is in use
```

`masterrecord ensure-database AppContext` creates the database on PostgreSQL and MySQL when it is not there; `ensure-created` also makes the tables.

### Reading the schema (1.43.0)

`ctx.database.listRelations()` (`[{ name, kind }]`: table, view, materialized view, foreign table), `listViews()`,
`relationKind(name)`, `listRoutines()`, `listTypes()`; `tableExists` answers base tables. `getColumns(t)` reports
`primaryKey`, `default` (a literal's value as text), `rawDefault` and `maxLength`; `listIndexes(t)` reports per-key
`order`/`collation`/`prefixLength`, `partial` + `predicate`, PostgreSQL `valid`/`ready` and `origin` (`'constraint'`
for a UNIQUE constraint's index), and lists an inline `.unique()` on SQLite too. `db.string(n)` is VARCHAR(n).

### Query Result Caching

MasterRecord can keep the result of a query and give it again without asking the database. The [query caching guide](./docs/QUERY_CACHING_GUIDE.md) has its rules and limits.

#### How It Works

```
┌─────────────────────────────────────────────────────┐
│              First-Level Cache (Identity Map)       │
│  - Request-scoped entity tracking                   │
│  - O(1) entity lookup                               │
│  - Already in MasterRecord                          │
└─────────────────────────────────────────────────────┘
                       ▼
┌─────────────────────────────────────────────────────┐
│       Second-Level Cache (Query Result Cache)       │
│  - Application-wide query result storage            │
│  - Automatic invalidation on data changes           │
│  - In memory, or in Redis for several processes     │
└─────────────────────────────────────────────────────┘
```

#### Basic Usage (Opt-In, Request-Scoped)

Caching is **opt-in**: a query with `.cache()` is kept for 5 seconds. `endRequest()` empties the cache. `count()`, `sum()` and the other aggregates always ask the database.

```javascript
const db = new AppContext();

// DEFAULT: No caching (always hits database)
const user = await db.User.findById(1);  // DB query
const user2 = await db.User.findById(1);  // DB query again (no cache)

// OPT-IN: Enable caching with .cache()
const categories = await db.Categories.cache().toList();  // DB query, cached
const categories2 = await db.Categories.cache().toList();  // Cache hit! (instant)

// Update invalidates cache automatically
const cat = await db.Categories.findById(1);
cat.name = "Updated";
await db.saveChanges();  // Cache for Categories table cleared

// End request (clears cache - like Active Record)
db.endRequest();  // Cache cleared for next request
```

**Web Application Pattern (Recommended):**
```javascript
// Express middleware - automatic request-scoped caching
app.use((req, res, next) => {
    req.db = new AppContext();

    // When the response is done: empty the cache and give the connection back
    res.on('close', async () => {
        req.db.endRequest();
        await req.db.close();
    });

    next();
});

// In your routes
app.get('/categories', async (req, res) => {
    // Cache is fresh for this request
    const categories = await req.db.Categories.cache().toList();
    res.json(categories);
    // Cache auto-cleared after response
});
```

#### Configuration

Configure caching via environment variables:

```bash
QUERY_CACHE_TTL=5000               # TTL in milliseconds (default: 5000)
QUERY_CACHE_SIZE=1000              # Max cache entries (default: 1000)
QUERY_CACHE_ENABLED=true           # Enable/disable globally (default: true)
```

**Note:**
- Cache is **opt-in per query** using `.cache()`
- Default TTL is **5 seconds**
- Call `db.endRequest()` to clear cache manually (recommended in middleware)
- These variables set the cache in memory. A Redis cache takes its settings in its constructor

#### Enable Caching for Specific Queries

Use `.cache()` for frequently accessed, rarely changed data:

```javascript
// DEFAULT: Always hits database (safe)
const liveData = await db.Analytics
    .where(a => a.date == $$, today)
    .toList();  // No caching (default)

// OPT-IN: Cache reference data
const categories = await db.Categories.cache().toList();  // Cached for 5 seconds (default TTL)
const settings = await db.Settings.cache().toList();  // Cached
const countries = await db.Countries.cache().toList();  // Cached

// When to use .cache():
// ✅ Reference data (categories, settings, countries)
// ✅ Rarely changing data (roles, permissions)
// ❌ User-specific data
// ❌ Real-time data
// ❌ Financial/critical data
```

#### Manual Cache Control

```javascript
const db = new AppContext();

// Check cache performance
const stats = db.getCacheStats();
console.log(stats);
// {
//   size: 45,
//   maxSize: 1000,
//   hits: 234,
//   misses: 67,
//   hitRate: '77.74%',
//   enabled: true
// }

// Clear cache manually
db.clearQueryCache();

// Disable caching temporarily
db.setQueryCacheEnabled(false);
const freshData = await db.User.toList();
db.setQueryCacheEnabled(true);
```

#### Redis-Based Distributed Caching (Production)

Several processes can share a cache in Redis. The client needs the methods of `ioredis` (`get`, `setex`, `keys`, `del`, `publish`, `subscribe`, `duplicate`, `on`):

```javascript
import Redis from 'ioredis';
import RedisQueryCache from 'masterrecord/Cache/RedisQueryCache';

const redis = new Redis(process.env.REDIS_URL);   // one client for the process

class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');

        // Use Redis cache in production
        if (process.env.NODE_ENV === 'production') {
            this._queryCache = new RedisQueryCache(redis, {
                ttl: 300,  // 5 minutes (seconds for Redis)
                prefix: 'myapp:'
            });
        }
        // In-memory cache used automatically in development

        this.dbset(User);
    }
}
```

- A row that comes from Redis is a row like any other: `save()`, relations and the key of a `belongsTo()` work (1.58.0; before, it was a plain object).
- A change made by one process is told to the others, which then drop their copies. A process that missed the message can answer with the old rows for up to 30 seconds.
- When Redis does not answer, the query goes to the database.

#### Cache Invalidation Strategy

MasterRecord automatically invalidates cache entries when data changes:

```javascript
// Query with caching enabled
const categories = await db.Categories.cache().toList();  // DB query, cached

// Any modification to Categories table invalidates ALL cached Category queries
const cat = await db.Categories.findById(1);
cat.name = "Updated";
await db.saveChanges();  // Invalidates all cached Categories queries

// Next cached query hits database (fresh data)
const categoriesAgain = await db.Categories.cache().toList();  // DB query (cache cleared)

// Non-cached queries are unaffected (always fresh)
const users = await db.User.toList();  // No .cache() = always DB query

// Queries for OTHER tables' caches are unaffected
const settings = await db.Settings.cache().toList();  // Still cached (different table)
```

**Invalidation rules:**
- `INSERT` invalidates all queries for that table
- `UPDATE` invalidates all queries for that table
- `DELETE` invalidates all queries for that table
- Queries for other tables are not affected

#### Best Practices

**DO use .cache():**
```javascript
// Reference data (rarely changes)
const categories = await db.Categories.cache().toList();
const settings = await db.Settings.cache().toList();
const countries = await db.Countries.cache().toList();
```

**DON'T use .cache():**
```javascript
// User-specific data (default is safe - no caching)
const user = await db.User.findById(userId);  // Always fresh

// Real-time data (default is safe)
const liveOrders = await db.Orders
    .where(o => o.status == $$, 'pending')
    .toList();  // Always fresh

// Financial transactions (default is safe)
const balance = await db.Transactions
    .where(t => t.user_id == $$, userId)
    .toList();  // Always fresh

// User-specific sensitive data (default is safe)
const permissions = await db.UserPermissions
    .where(p => p.user_id == $$, userId)
    .toList();  // Always fresh
```

#### Monitoring Cache Performance

```javascript
// Log cache stats periodically
setInterval(() => {
    const stats = db.getCacheStats();
    console.log(`Cache: ${stats.hitRate} hit rate, ${stats.size}/${stats.maxSize} entries`);

    // Watch for low hit rates (< 50% might indicate poor cache strategy)
    if (parseFloat(stats.hitRate) < 50) {
        console.warn('Cache hit rate is low, consider tuning cache TTL or size');
    }
}, 60000);
```

#### Important: Shared Cache Behavior

**There is one cache for the process, shared by every context.** So `endRequest()` empties it for the other requests too:

```javascript
const db1 = new AppContext();
const db2 = new AppContext();

// Context 1: Cache data with .cache()
const categories1 = await db1.Categories.cache().toList();  // DB query, cached

// Context 2: Sees cached data
const categories2 = await db2.Categories.cache().toList();  // Cache hit!

// Context 2: Updates invalidate cache for BOTH contexts
const cat = await db2.Categories.findById(1);
cat.name = "Updated";
await db2.saveChanges();  // Invalidates shared cache

// Context 1: Sees fresh data
const categories3 = await db1.Categories.cache().toList();  // Cache miss, fresh data
console.log(categories3[0].name);  // "Updated"
```

Contexts for two databases never share an entry, also when their tables have the same names (1.55.0). Inside a transaction `.cache()` reads from the database.

### Multi-Context Applications

Manage multiple databases in one application:

```javascript
// contexts/userContext.js
class UserContext extends context {
    constructor() {
        super();
        this.env({ type: 'postgres', database: 'users_db', ... });
        this.dbset(User);
        this.dbset(Profile);
    }
}

// contexts/analyticsContext.js
class AnalyticsContext extends context {
    constructor() {
        super();
        this.env({ type: 'postgres', database: 'analytics_db', ... });
        this.dbset(Event);
        this.dbset(Metric);
    }
}

// Usage
const userDb = new UserContext();
const analyticsDb = new AnalyticsContext();

const user = await userDb.User.findById(123);
const event = analyticsDb.Event.new();
event.name = 'user_login';
event.user_id = user.id;
await analyticsDb.saveChanges();
```

```bash
# Migrate all contexts at once
masterrecord update-database-all
```

### Raw SQL Queries

For SQL the query builder can't express, use the **engine-agnostic** escape hatch `db.query(sql, params)` (alias `db.execute(sql, params)`). It works the same on SQLite, MySQL, and PostgreSQL and returns an **array of row objects** for row-returning statements:

```javascript
// SELECT → array of rows (all engines)
const users = await db.query(
    'SELECT * FROM "User" WHERE age > $1 AND status = $2',   // Postgres: $1,$2
    [25, 'active']
);
// SQLite / MySQL use ? placeholders:
const users = await db.query('SELECT * FROM User WHERE age > ? AND status = ?', [25, 'active']);

// Writes — reads naturally as execute() (works on every engine)
await db.execute('UPDATE Step SET run_id = ? WHERE id = ?', ['run_x', 1]);
```

> **Do not reach into `db.db`.** That is the *raw, engine-specific driver* — `db.db.prepare()` is better-sqlite3's synchronous API and does **not** exist on mysql2/pg, so code written against it works on SQLite and breaks on MySQL/Postgres. (On a non-SQLite engine, `db.db.prepare()` now throws a descriptive error pointing you here.) Prefer the ORM (`db.User.where(...).toList()`); use `db.query()` only when you must.

Placeholders are engine-native (`?` for SQLite/MySQL, `$1,$2,…` for Postgres) — `query()` passes them straight through, so a raw statement is as portable as the SQL you write. For fully portable code, prefer the query builder.

## API Reference

### Context Methods

```javascript
// Entity registration
context.dbset(EntityClass)
context.dbset(EntityClass, 'custom_table_name')
context.compositeIndex(EntityClass, columns, options)   // before the dbset() of the class

// Save changes (all databases now async)
await context.saveChanges()  // PostgreSQL, MySQL, SQLite (all async)

// Add/Remove entities
context.EntityName.add(entity)
context.remove(entity)

// Write now, without the change tracker or saveChanges()
await context.EntityName.insert(row)                       // one row or an array; returns what was stored
await context.EntityName.upsert(rows, { on: ['email'], update: ['name'] })
await context.EntityName.where(query, ...params).executeUpdate({ field: value })
await context.EntityName.where(query, ...params).executeDelete()

// Transactions
await context.transaction(fn, options)
await context.beginTransaction(options)                    // then commit() or rollback()
context.inTransaction                                      // is the running code in this context's transaction?

// Attach detached entities (like Entity Framework's Update())
context.attach(entity)                        // Attach and mark as modified
context.attach(entity, { field: value })      // Attach with specific changes
context.attachAll([entity1, entity2])         // Attach multiple entities
await context.update('Entity', id, changes)   // Update by primary key

// Engine-agnostic raw SQL (escape hatch — prefer the query builder)
await context.query(sql, params)              // raw SQL → array of rows (all engines)
await context.execute(sql, params)            // alias; reads naturally for writes

// Cache management
context.getCacheStats()              // Get cache statistics
context.clearQueryCache()            // Clear all cached queries
context.endRequest()                 // End request and clear cache (like Active Record)
context.setQueryCacheEnabled(bool)   // Enable/disable caching

// When the work is done
await context.close()                // forget the rows and give the connection back
await AppContext.closeAll()          // at shutdown: close every connection of the process
```

### Query Methods

```javascript
// Chainable query builders (do not execute query)
.where(query, ...params)         // Add WHERE condition
.and(query, ...params)           // Add AND condition
.orderBy(field)                  // Sort ascending; .orderBy(field, { nulls: 'last' }) places rows without a value (1.62.0)
.orderByDescending(field)        // Sort descending
.thenBy(field)                   // Next sort column; also thenByDescending(field)
.skip(number)                    // Skip N records
.take(number)                    // Limit to N records
.include(relationship)           // Load a relation with the rows; thenInclude() for the next level
.asNoTracking()                  // Read only: the context keeps nothing
.search({ in, query })           // Full-text search
.join(context.Other, key, key)   // Also leftJoin(); then pick()
.pick(columns)                   // Plain objects with the columns you name
.cache()                         // Enable caching for this query (opt-in)

// Terminal methods (execute query - ALL REQUIRE AWAIT)
await .toList()                  // Return array of all records
await .single()                  // Return one or null
await .first()                   // Return first or null
await .last()                    // Return last or null
await .count()                   // Return count
await .any()                     // Return boolean, like exists()
await .pluck(field)              // Return one column as an array
await .sum(field)                // Also avg, min, max, countDistinct, sumLength
await .groupBy(field).aggregate({ n: 'count' })   // One plain object for each group

// Convenience methods (REQUIRE AWAIT)
await .findById(id)              // Find by primary key
.new()                           // Create new entity instance (synchronous)

// Entity methods (Active Record style - REQUIRE AWAIT)
await entity.save()              // Save this entity (and all tracked changes)
await entity.delete()            // Delete this entity
await entity.reload()            // Reload from database, discarding changes
entity.clone()                   // Create a copy for duplication (synchronous)
entity.toObject(options)         // Convert to plain JavaScript object (synchronous)
entity.toJSON()                  // JSON.stringify compatibility (synchronous)
```

These are the common ones. The [methods reference](./docs/METHODS_REFERENCE.md) has all of them, with the version each came in and its
Entity Framework counterpart, and also the [environment settings](./docs/METHODS_REFERENCE.md#environment-settings).

---

## Entity Serialization

### .toObject(options)

Convert a MasterRecord entity to a plain JavaScript object, removing all internal properties and handling circular references automatically.

**Parameters:**
- `options.includeRelationships` (boolean, default: `true`) - Include the related rows that are loaded, by `include()` or by `await user.Posts`
- `options.depth` (number, default: `1`) - How many relations deep the object goes: `0` gives the columns only, `2` also the related rows of the related rows

**Examples:**

```javascript
// Basic usage - get plain object
const user = await db.User.findById(1);
const plain = user.toObject();
console.log(plain);
// { id: 1, name: 'Alice', email: 'alice@example.com', age: 28 }

// With its related rows: load them first
const withPosts = await db.User.where(u => u.id == $$, 1).include(u => u.Posts).single();
console.log(withPosts.toObject());
// {
//   id: 1,
//   name: 'Alice',
//   Posts: [
//     { id: 10, title: 'First Post', content: '...' },
//     { id: 11, title: 'Second Post', content: '...' }
//   ]
// }

// Exclude relationships
const shallow = withPosts.toObject({ includeRelationships: false });
```

The key of a `belongsTo()` is not in the object. Add it when you need it: `{ ...post.toObject(), user_id: post.user_id }`.

Load the relations before you call it: `.toObject()` sends no query, so a relation that is not loaded is not in the object (1.55.0).

**Circular Reference Protection:**

When two loaded rows refer to each other, `.toObject()` stops at the row it has already seen and writes `{ __circular: true, __entityName: 'User' }` there.

### .toJSON()

Used automatically by `JSON.stringify()` and Express `res.json()`. Returns the same as `.toObject({ includeRelationships: false })`, so send
`user.toObject()` when the answer should have the related rows.

**Examples:**

```javascript
// JSON.stringify automatically calls toJSON()
const user = await db.User.findById(1);
const json = JSON.stringify(user);
console.log(json);
// '{"id":1,"name":"Alice","email":"alice@example.com"}'

// Express automatically uses toJSON()
app.get('/api/users/:id', async (req, res) => {
    const user = await db.User.findById(req.params.id);
    res.json(user);  // ✅ Works automatically!
});

// Array of entities
app.get('/api/users', async (req, res) => {
    const users = await db.User.toList();
    res.json(users);  // ✅ Each entity's toJSON() called automatically
});
```

---

## Entity Instance Methods

### .delete()

Delete an entity without manually calling `context.remove()` and `context.saveChanges()`.

**Example:**

```javascript
// Before
const user = await db.User.findById(1);
db.remove(user);
await db.saveChanges();

// After (Active Record style)
const user = await db.User.findById(1);
await user.delete();  // ✅ Entity deletes itself
```

**Cascade Deletion:**

If your entity has cascade delete rules, they will be applied automatically:

```javascript
class User {
    id(db) { db.integer().primary().auto(); }

    Posts(db) { db.hasMany('Post'); }
}

class Post {
    id(db) { db.integer().primary().auto(); }

    // The posts go with the user. To keep them: .nullable().stopCascadeOnDelete(), which empties user_id.
    // On the hasMany() above it does the same (1.58.0), as long as user_id is nullable here
    User(db) { db.belongsTo('User'); }
}

const user = await db.User.findById(1);
await user.delete();  // ✅ Also deletes related Posts automatically
```

With `manyToMany()` and `hasManyThrough()` only the links go, the rows of the join table. The rows on the other side stay:

```javascript
const post = await db.Post.findById(1);
await post.tags;      // loaded or not, it makes no difference (before 1.59.0, loaded tags were deleted)
await post.delete();  // deletes the post and its links; every tag stays
```

### .reload()

Refresh an entity from the database, discarding any unsaved changes.

**Example:**

```javascript
const user = await db.User.findById(1);
console.log(user.name);  // 'Alice'

user.name = 'Modified';
console.log(user.name);  // 'Modified'

await user.reload();  // ✅ Fetch fresh data from database
console.log(user.name);  // 'Alice' - changes discarded
```

**Use Cases:**
- Discard unsaved changes
- Refresh stale data after external updates
- Synchronize after concurrent modifications
- Reset entity to clean state

### .clone()

Create a copy of an entity for duplication (primary key excluded).

**Example:**

```javascript
const user = await db.User.findById(1);
const duplicate = user.clone();

duplicate.name = 'Copy of ' + user.name;
duplicate.email = 'copy@example.com';

await duplicate.save();
console.log(duplicate.id);  // ✅ New ID (different from original)
```

**Notes:**
- Primary key is automatically excluded
- Relationships are not cloned (set manually if needed)
- Useful for templates and duplicating records

---

## Query Helper Methods

### .first()

Get the first record in the query's own order, or by primary key when it has none.

**Example:**

```javascript
// Automatically orders by primary key
const firstUser = await db.User.first();

// With custom order (respects existing orderBy)
const newestUser = await db.User
    .orderByDescending(u => u.created_at)
    .first();

// With conditions
const firstActive = await db.User
    .where(u => u.status == $$, 'active')
    .first();
```

### .last()

Get the last record in the query's own order, or by primary key when it has none.

**Example:**

```javascript
const lastUser = await db.User.last();

// With custom order: the last row of that order
const newestUser = await db.User
    .orderBy(u => u.created_at)
    .last();
```

### .exists()

Check if any records match the query (returns boolean).

**Example:**

```javascript
// Before
const count = await db.User
    .where(u => u.email == $$, 'test@example.com')
    .count();
const exists = count > 0;

// After
const exists = await db.User
    .where(u => u.email == $$, 'test@example.com')
    .exists();

if (exists) {
    throw new Error('Email already registered');
}

// Check if any users exist
const hasUsers = await db.User.exists();
if (!hasUsers) {
    // Create default admin user
}
```

### .pluck(fieldName)

Extract a single column as an array.

**Example:**

```javascript
// Get all active user emails
const emails = await db.User
    .where(u => u.status == $$, 'active')
    .pluck('email');
console.log(emails);
// ['alice@example.com', 'bob@example.com', 'charlie@example.com']

// Get all user IDs
const ids = await db.User.pluck('id');
console.log(ids);  // [1, 2, 3, 4, 5]

// With sorting
const recentEmails = await db.User
    .orderByDescending(u => u.created_at)
    .take(10)
    .pluck('email');
```

---

## Lifecycle Hooks

Add lifecycle hooks to your entity definitions to execute logic before/after database operations.

**Available Hooks:**
- `beforeSave()` - Execute before insert or update
- `afterSave()` - Execute after insert or update
- `beforeDelete()` - Execute before deletion
- `afterDelete()` - Execute after deletion

A hook can write with the context of its save, for example a row in a log. That write belongs to the save and is
taken back with it. Calling `saveChanges()` in a hook of the same context is an error (1.62.0).

**Example:**

```javascript
import bcrypt from 'bcrypt';

class User {
    id(db) { db.integer().primary().auto(); }
    email(db) { db.string(); }
    password(db) { db.string(); }
    created_at(db) { db.datetime(); }
    updated_at(db) { db.datetime(); }
    role(db) { db.string(); }

    // Hash the password (when changed) and stamp timestamps before saving.
    beforeSave() {
        if (this.__dirtyFields.includes('password')) {
            this.password = bcrypt.hashSync(this.password, 10);
        }
        if (this.__state === 'insert') {
            this.created_at = new Date().toISOString();
        }
        this.updated_at = new Date().toISOString();
    }

    // Log after successful save
    afterSave() {
        console.log(`User ${this.id} saved successfully`);
    }

    // Prevent deleting admin users
    beforeDelete() {
        if (this.role === 'admin') {
            throw new Error('Cannot delete admin user');
        }
    }

    // Cleanup related data after deletion
    async afterDelete() {
        console.log(`User ${this.id} deleted, cleaning up related data...`);
        // Cleanup logic here (e.g., delete user files, clear cache)
    }
}
```

**Usage:**

```javascript
// Hooks execute automatically during save
const user = db.User.new();
user.email = 'alice@example.com';
user.password = 'plain-text-password';
await user.save();
// ✅ beforeSave() hashes password automatically
// ✅ afterSave() logs success message

// Load and update
const user = await db.User.findById(1);
user.email = 'newemail@example.com';
await user.save();
// ✅ beforeSave() sets updated_at timestamp
// ✅ Password not re-hashed (not in dirtyFields)

// Hooks can prevent operations
const admin = await db.User.where(u => u.role == $$, 'admin').single();
try {
    await admin.delete();
} catch (error) {
    console.log(error.message);  // "Cannot delete admin user"
}
// ✅ beforeDelete() prevented deletion
```

**Hook Execution Order:**

```javascript
// Insert:
// 1. beforeSave()
// 2. SQL INSERT
// 3. afterSave()

// Update:
// 1. beforeSave()
// 2. SQL UPDATE
// 3. afterSave()

// Delete:
// 1. beforeDelete()
// 2. SQL DELETE
// 3. afterDelete()
```

**Notes:**
- Hooks can be async (use `async` keyword)
- Exceptions in `before*` hooks prevent the operation
- Hooks execute for each entity during batch operations
- They run for `add()`, `.new()`, `insert()` and `bulkCreate()` alike, for the new parents a save brings along, and for the rows in a
  new row's lists. `upsert()`, `executeUpdate()` and `bulkUpdate()` run none
- A change made in `afterSave()` is not saved
- Access entity state via `this.__state` ('insert', 'modified', 'delete')
- Access changed fields via `this.__dirtyFields` array

---

## Field Constraints & Indexes

Define database constraints and performance indexes using the fluent API:

```javascript
class User {
    id(db) {
        db.integer().primary().auto();
    }

    email(db) {
        db.string()
          .notNullable()
          .unique();  // No two rows with the same value
    }

    username(db) {
        db.string()
          .notNullable()
          .index('idx_username_custom');  // Custom index name
    }

    status(db) {
        db.string().nullable();
    }

    created_at(db) {
        // Temporal columns are TEXT on every engine — set the value in app
        // code or a beforeSave hook (a DB-side CURRENT_TIMESTAMP default is not
        // portable). Write epoch-millis or an ISO string.
        db.datetime();
    }
}
```

### Available Constraint Methods

- `.notNullable()` - Column cannot be NULL; `insert()`, `add()` and a change of a saved row also refuse a blank string (a row made with `new()`, `upsert()`, `executeUpdate()` and the bulk methods do not)
- `.notNullable({ allowEmpty: true })` - Column cannot be NULL, but a string or text column may hold `''` (1.44.0)
- `.nullable()` - Column can be NULL (default)
- `.unique()` - Unique constraint (enforces uniqueness at DB level)
- `.index()` - Creates performance index (auto-generated name: `idx_tablename_columnname`)
- `.index('custom_name')` - Creates index with custom name
- `.primary()` - Primary key (automatically indexed)
- `.default(value)` - Default value; `.defaultSql(sql)`, `.computed(sql)` and `.check(sql)` for what the database works out itself

The others are in the [methods reference](./docs/METHODS_REFERENCE.md#columns-and-relations-model-builder).

### Index vs Unique Constraint

**Understanding the difference:**

- `.unique()` creates a UNIQUE constraint (prevents duplicate values). The database keeps an index for it, so reads by this column are fast too
- `.index()` creates a performance index (improves query speed, allows duplicates)
- Both together make a second index without a use

**Examples:**

```javascript
// Email must be unique
email(db) {
    db.string().notNullable().unique();
}

// Username indexed for fast lookups (allows duplicates)
username(db) {
    db.string().notNullable().index();
}
```

### Automatic Index Migration

A new table gets its indexes from `createTable()`. When you add `.index()` to a field of a table that exists, `add-migration` writes the call:

```javascript
class AddEmailIndex extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.createIndex({ tableName: 'User', columnName: 'email', indexName: 'idx_user_email' });
    }

    async down(table) {
        await this.init(table);
        await this.dropIndex({ tableName: 'User', columnName: 'email', indexName: 'idx_user_email' });
    }
}
```

The generated `down()` drops the index too (1.55.0). In a migration from an older version, add the line yourself.

---

## Composite Indexes

Create multi-column indexes for queries that filter or sort on multiple columns together.

### API - Two Ways to Define

**Option A: Entity Class (Recommended for core indexes)**

```javascript
class CreditLedger {
    id(db) {
        db.integer().primary().auto();
    }

    organization_id(db) {
        db.integer().notNullable();
    }

    created_at(db) {
        // Temporal columns are TEXT on every engine — set the value in app
        // code or a beforeSave hook (a DB-side CURRENT_TIMESTAMP default is not
        // portable). Write epoch-millis or an ISO string.
        db.datetime();
    }

    resource_type(db) {
        db.string().notNullable();
    }

    resource_id(db) {
        db.integer().notNullable();
    }

    status(db) {
        db.string();
    }

    // Define composite indexes in entity
    static compositeIndexes = [
        // Simple array - auto-generates name
        ['organization_id', 'created_at'],
        ['resource_type', 'resource_id'],

        // With custom name
        {
            columns: ['status', 'created_at'],
            name: 'idx_status_timeline'
        },

        // Unique composite index
        {
            columns: ['organization_id', 'resource_type', 'resource_id'],
            unique: true
        }
    ];
}
```

**Option B: Context-Level (For environment-specific or centralized schema)**

```javascript
class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');

        // Before the dbset() of the class: after it, they have no effect
        this.compositeIndex(CreditLedger, ['organization_id', 'created_at']);
        this.compositeIndex(CreditLedger, ['resource_type', 'resource_id']);
        this.compositeIndex(CreditLedger, ['status', 'created_at'], {
            name: 'idx_status_timeline'
        });

        // Can also use table name as string
        this.compositeIndex('CreditLedger', ['organization_id', 'resource_type', 'resource_id'], { unique: true });

        this.dbset(CreditLedger);
    }
}
```

**Combined Usage (Best of Both)**

```javascript
class User {
    email(db) { db.string(); }
    tenant_id(db) { db.integer(); }
    last_name(db) { db.string(); }
    first_name(db) { db.string(); }

    // Core indexes in entity
    static compositeIndexes = [
        ['last_name', 'first_name']
    ];
}

class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');

        // Add tenant-specific index for multi-tenant deployments
        if (process.env.MULTI_TENANT === 'true') {
            this.compositeIndex(User, ['tenant_id', 'email'], { unique: true });
        }

        // Add performance index for production
        if (process.env.NODE_ENV === 'production') {
            this.compositeIndex(User, ['tenant_id', 'last_name']);
        }

        this.dbset(User);
    }
}
```

### When to Use Composite Indexes

Composite indexes are most effective for queries that:
1. **Filter on multiple columns**: `WHERE org_id = ? AND status = ?`
2. **Filter and sort**: `WHERE status = ? ORDER BY created_at`
3. **Enforce uniqueness**: Unique constraint on multiple columns together

**Example queries that benefit:**

```javascript
// Benefits from composite index (organization_id, created_at)
const ledger = await db.CreditLedger
    .where(c => c.organization_id == $$, orgId)
    .orderBy(c => c.created_at)
    .toList();

// Benefits from composite index (resource_type, resource_id)
const entry = await db.CreditLedger
    .where(c => c.resource_type == $$ && c.resource_id == $$, 'Order', 123)
    .single();
```

### Column Order Matters

The order of columns in a composite index affects query performance:

```javascript
static compositeIndexes = [
    // Index: (status, created_at)
    ['status', 'created_at']
];

// ✅ FAST: Uses index efficiently
// WHERE status = ? ORDER BY created_at
await db.Orders
    .where(o => o.status == $$, 'pending')
    .orderBy(o => o.created_at)
    .toList();

// ⚠️ SLOWER: Can only use first column
// WHERE created_at > ?
await db.Orders
    .where(o => o.created_at > $$, yesterday)
    .toList();
```

**Rule of thumb:** Put the most selective (filtered) columns first, then sort columns.

### Automatic Migration Generation

A new table gets its composite indexes from `createTable()`. For a table that exists, `add-migration` writes the call into `up()`:

```javascript
await this.createCompositeIndex({
    tableName: 'CreditLedger',
    columns: ['organization_id', 'created_at'],
    indexName: 'idx_creditledger_organization_id_created_at',
    unique: false
});
```

As with a single index, add `await this.dropCompositeIndex({ tableName, indexName })` to `down()` yourself.

### Single vs Composite Indexes

```javascript
class User {
    email(db) {
        db.string().index();  // Single-column index
    }

    first_name(db) {
        db.string();  // Part of composite below
    }

    last_name(db) {
        db.string();  // Part of composite below
    }

    static compositeIndexes = [
        // Composite index for name lookups
        ['last_name', 'first_name']
    ];
}
```

**When to use single vs composite:**
- **Single index**: Column queried independently (`WHERE email = ?`)
- **Composite index**: Columns queried together (`WHERE last_name = ? AND first_name = ?`)

### Partial / Filtered Indexes

Add a `where` predicate to index on (and enforce uniqueness over) only the rows that match — the same capability as EF Core's `HasFilter`, TypeORM/Sequelize `where`, Rails `:where`, and Django `condition`.

The canonical use is **one-default-per-scope** — at most one `is_default = 1` row per `scope_id`, enforced by the database:

```javascript
// In a migration, after the table exists
await this.createCompositeIndex({
    tableName: 'Setting',
    columns: ['scope_id'],
    indexName: 'one_default_per_scope',
    unique: true,
    where: { column: 'is_default', equals: 1 },
});
// single-column form: this.createIndex({ tableName, columnName, indexName, unique: true, where })
```

`compositeIndexes` and `compositeIndex()` take the same `where` (before 1.55.0 a new table got such an index without it). Other common uses: unique email among non-deleted rows (`where: { column: 'deleted_at', isNull: true }`), indexing only active records
(`where: { column: 'status', equals: 'active' }`). The [migrations guide](./docs/MIGRATIONS_GUIDE.md#partial-indexes-a-declarative-where-1430) has every
form of the condition (1.43.0).

A unique index lets rows without a value be there twice: `NULL` is never equal to `NULL`. Say what such a row counts as (1.62.0):

```javascript
static compositeIndexes = [
    // One tag of a name per tenant, and one for "no tenant". 'Urgent' and 'urgent' are the same name.
    { columns: [{ column: 'tenant_id', ifNull: 0 }, { column: 'name', lower: true }], unique: true }
];
```

| Engine | Behavior |
| --- | --- |
| PostgreSQL | native partial index (`CREATE UNIQUE INDEX … WHERE …`) |
| SQLite | native partial index (3.8+) |
| MySQL | **not supported** — MySQL has no partial indexes. masterrecord **throws** at migration time (rather than silently creating a non-filtered index that would enforce the wrong constraint). Enforce the invariant in the write path (a transactional clear-then-set) or use a generated column. |

> A `where` as a string of SQL still works for older migrations. It is sent as it is, so it is not a place for user input.

---

## Seed Data

Define seed data in your context file, and `add-migration` writes it into the migration.

### Context-Level Seed API (Recommended)

```javascript
class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');

        // Single seed record
        this.dbset(User).seed({
            user_name: 'admin',
            first_name: 'System',
            last_name: 'Administrator',
            email: 'admin@bookbag.ai',
            system_role: 'system_admin',
            admin_type: 'engineering',
            onboarding_completed: 1,
            availability_status: 'online'
        });

        // Chain multiple records
        this.dbset(Post)
            .seed({ title: 'Welcome', content: 'Hello world', author_id: 1 })
            .seed({ title: 'Getting Started', content: 'Tutorial', author_id: 1 });

        // Bulk seed with array
        this.dbset(Category).seed([
            { name: 'Technology', slug: 'tech' },
            { name: 'Business', slug: 'biz' },
            { name: 'Science', slug: 'science' }
        ]);
    }
}
```

### Automatic seed data

When you define seed data on the context, `add-migration` compiles it into idempotent `this.seed(...)` calls in the generated migration:

```javascript
// Your context definition triggers this migration
class Migration_20250205_123456 extends masterrecord.schema {
    async up(table) {
        await this.init(table);

        // Generated idempotent seed calls — INSERT OR IGNORE (SQLite) /
        // INSERT IGNORE (MySQL) / ON CONFLICT DO NOTHING (PostgreSQL)
        await this.seed('User', {
            user_name: 'admin',
            first_name: 'System',
            last_name: 'Administrator',
            email: 'admin@bookbag.ai',
            system_role: 'system_admin',
            admin_type: 'engineering',
            onboarding_completed: 1,
            availability_status: 'online'
        });

        await this.seed('Post', { title: 'Welcome', content: 'Hello world', author_id: 1 });
        await this.seed('Post', { title: 'Getting Started', content: 'Tutorial', author_id: 1 });
    }

    async down(table) {
        await this.init(table);
        // Seed data typically not removed in down migrations
    }
}
```

A later `add-migration` writes only the seeds that are new or changed (1.55.0; before, all of them, and a row without a key was inserted once more). The
row of a changed seed stays as it is when its key exists, unless the seed is an upsert.

The seeds come after all tables, parents before children. Register a parent with `dbset()` before its children all the same: the tables are made in that order.

### Benefits of context-level seed

1. **Declarative**: seed data lives with your context definition and is versioned alongside the schema.
2. **Idempotent**: the generated `this.seed()` calls use the engine's insert-or-ignore form, so a row whose key exists is left alone.
3. **Environment-aware**: scope seeds with `.when(env)`, and use upsert / `seedFactory` for generated data.

> **Note:** generated seeds are raw parameterized INSERTs (via `this.seed()`), so they do **not** run entity lifecycle hooks (`beforeSave`/`afterSave`) or validators. If you need those to run on seeded rows, insert them through `context.Entity.new()` + `save()` in application code instead.

### Manual Seed Methods (Advanced)

For more control, use raw SQL seed methods directly in migrations:

```javascript
class Migration_20250205_123456 extends masterrecord.schema {
    async up(table) {
        await this.init(table);

        // Single record with raw SQL
        await this.seed('User', {
            user_name: 'admin',
            email: 'admin@bookbag.ai'
        });

        // Bulk insert with raw SQL (more performant for large datasets). Every row needs the same columns
        await this.bulkSeed('Category', [
            { name: 'Technology', slug: 'tech' },
            { name: 'Business', slug: 'biz' },
            { name: 'Science', slug: 'science' }
        ]);
    }
}
```

**When to use manual seed methods:**
- Large datasets (1000+ records) - `bulkSeed()` is more performant
- Need raw SQL control
- Don't need lifecycle hooks or validation

### Idempotency

**Both** routes are idempotent — context-level seed compiles to `this.seed()`, and `this.seed()` emits the engine's insert-or-ignore form:
- SQLite: `INSERT OR IGNORE INTO`
- MySQL: `INSERT IGNORE INTO`
- PostgreSQL: `INSERT ... ON CONFLICT DO NOTHING`

Re-running a migration does not throw on an existing key and does not create it twice.

```javascript
// Context-level (declarative) — generated into a this.seed() migration
this.dbset(User).seed({ id: 1, name: 'admin' });

// Manual (in a migration) — identical idempotent behavior
class Migration_xyz extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.seed('User', { id: 1, name: 'admin' }); // safe to re-run
    }
}
```

Idempotency relies on a primary key or unique constraint on the target table — that's what the engine's ignore/conflict clause keys on.

### Best Practices

1. **Use context-level seed** for declarative bootstrap data (admin users, default categories, lookup tables) you want versioned with the schema.
2. **Use manual `this.seed()` / `this.bulkSeed()`** when you want the seed written explicitly in a specific migration; `bulkSeed` puts rows with the same columns in one INSERT, so prefer it for large datasets.
3. **Both are idempotent** for rows with a primary key or a unique value.
4. **Keep seed data minimal** - only essential bootstrap data.
5. **Use fixtures/factories** for test data, not seed methods.
6. **Don't delete seed data** in down migrations (can cause referential integrity issues).
7. If you need lifecycle hooks/validators to run on seeded rows, insert via `context.Entity.new()` + `save()` in app code rather than `seed()`.

### Example: Multi-Tenant Seed Data

```javascript
class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');

        // Seed default tenant
        this.dbset(Tenant).seed({
            name: 'Default Organization',
            slug: 'default',
            is_active: 1
        });

        // Seed system admin
        this.dbset(User).seed({
            email: 'admin@system.com',
            tenant_id: 1,
            role: 'system_admin'
        });

        // Seed default permissions
        this.dbset(Permission).seed([
            { name: 'users.read', description: 'Read users' },
            { name: 'users.write', description: 'Create/update users' },
            { name: 'users.delete', description: 'Delete users' }
        ]);
    }
}
```

---

## Advanced Seed Data Features

More options for the seeds of a context:

### 1. Down Migrations - Removing Seeds

A generated `down()` leaves the seeded rows alone. When it should remove them and the table stays, write it yourself:

```javascript
async down(table) {
    await this.init(table);
    await this.context.User.where(u => u.email == $$, 'admin@example.com').executeDelete();
}
```

`this.seedConfig({ generateDownMigrations: true })`, before the `dbset()` calls, generates such code for the seeds with a primary key. In a migration generated before 1.55.0 that
code deletes nothing: replace it with the line above.

---

### 2. Conditional Seeding - Environment-Based Data

Seed different data based on environment:

```javascript
class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');

        // Development/test only seed data
        this.dbset(User)
            .seed({ name: 'Test User', email: 'test@example.com' })
            .when('development', 'test');

        // Production-only seed data
        this.dbset(Config)
            .seed({ key: 'api_endpoint', value: 'https://api.production.com' })
            .when('production');

        // Multiple environments
        this.dbset(Feature)
            .seed({ name: 'beta_feature', enabled: true })
            .when('staging', 'production');
    }
}
```

**How It Works:**
- Migration code is filtered at **generation time** (not runtime)
- Only seed data matching current environment is included in migration
- Cleaner migrations, no runtime overhead

**Environment Detection:**
- Uses `process.env.NODE_ENV` or `process.env.master`
- Defaults to 'development' if not set
- Supports multiple environments per seed

---

### 3. Order of the Seeds

Within one table, seeds run in the order you wrote them. Tables run by their foreign keys, parents first (1.55.0). The tables themselves are made in the order of their first `dbset()`, so register parents first:

```javascript
class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');

        this.dbset(User).seed({ id: 1, name: 'admin' });
        this.dbset(Post).seed({ title: 'Welcome', user_id: 1 });    // after User
    }
}
```

---

### 4. Seed Factories - Parameterized Data Generation

Generate multiple seed records with variations:

```javascript
class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');

        // Inline factory with generator function. seedFactory(), when() and upsert() come after a seed()
        this.dbset(User).seed([]).seedFactory(10, i => ({
            name: `User ${i}`,
            email: `user${i}@example.com`,
            role: 'member',
            created_at: Date.now()
        }));

        // External factory class
        this.dbset(User).seed(UserFactory.admin({
            email: 'custom@example.com'
        }));
    }
}

// External factory pattern
class UserFactory {
    static admin(overrides = {}) {
        return {
            name: 'Admin User',
            email: 'admin@example.com',
            role: 'admin',
            is_active: true,
            ...overrides
        };
    }

    static members(count) {
        return Array.from({ length: count }, (_, i) => ({
            name: `Member ${i}`,
            email: `member${i}@example.com`,
            role: 'member'
        }));
    }
}
```

The generated migration has one `await this.seed('User', { … })` for each row.

**Use Cases:**
- Generate test users for development
- Create sample data for demos
- Populate lookup tables with variations
- Bulk seed with consistent patterns

**Faker Integration (Optional):**
```javascript
import { faker } from '@faker-js/faker';

this.dbset(User).seed([]).seedFactory(100, i => ({
    name: faker.person.fullName(),
    email: faker.internet.email(),
    bio: faker.lorem.paragraph()
}));
```

---

### 5. Upsert - Update if Exists, Insert if Not

Create idempotent seed data that can run multiple times:

```javascript
class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');

        // Context-level default (all seeds after it become upserts)
        // this.seedConfig({ defaultStrategy: 'upsert' });

        // Upsert by primary key
        this.dbset(User)
            .seed({ id: 1, name: 'admin', email: 'admin@example.com' })
            .upsert();

        // Upsert by custom field (business key)
        this.dbset(User)
            .seed({ email: 'admin@example.com', name: 'Administrator' })
            .upsert({ conflictKey: 'email' });

        // Partial update (only update specific fields)
        this.dbset(Config)
            .seed({ key: 'api_url', value: 'https://new-api.com', updated_at: Date.now() })
            .upsert({
                conflictKey: 'key',
                updateFields: ['value', 'updated_at']  // Don't update other fields
            });
    }
}
```

**Generated Migration:**
```javascript
async up(table) {
    await this.init(table);

    // Check-then-update pattern (database-agnostic)
    {
        const existing = await this.context.User.where(r => r.email == 'admin@example.com').single();
        if (existing) {
            existing.name = 'Administrator';
            await existing.save();
        } else {
            await this.seed('User', { email: 'admin@example.com', name: 'Administrator' });
        }
    }
}
```

**Use Cases:**
- Configuration tables that need updates
- Master data that changes over time
- Idempotent migrations (can run multiple times safely)
- CI/CD pipelines where migrations may re-run

**Benefits:**
- Database-agnostic (works on SQLite, MySQL, PostgreSQL)
- Triggers ORM lifecycle hooks (`beforeSave`, `afterSave`)
- Type-safe and validated
- Prevents duplicate key errors

---

### Seed Configuration API

```javascript
// In context constructor
this.seedConfig({
    defaultStrategy: 'insert',         // 'insert' | 'upsert'
    generateDownMigrations: false      // leave it off, see "Removing Seeds"
});
```

### Enhanced Seed Methods

```javascript
// Context-level seed API (extended)
this.dbset(EntityName).seed(data)                              // Basic seed
    .seed(moreData)                                            // Chainable
    .seedFactory(count, generatorFn)                           // Factory pattern
    .when(...environments)                                     // Conditional
    .upsert({ conflictKey, updateFields })                     // Upsert mode

// Examples
this.dbset(User)
    .seed({ name: 'admin' })                                   // Single record
    .seed([{ name: 'user1' }, { name: 'user2' }])             // Array
    .seedFactory(10, i => ({ name: `User ${i}` }))            // Factory
    .when('development', 'test')                               // Conditional
    .upsert({ conflictKey: 'email' });                         // Upsert
```

---

## Business Logic Validation

Add validators to your entity definitions for automatic validation on property assignment.

**Built-in Validators:**
- `required(message)` - Field must have a value
- `email(message)` - Must be valid email format
- `minLength(length, message)` - Minimum string length
- `maxLength(length, message)` - Maximum string length
- `pattern(regex, message)` - Must match regex pattern
- `min(value, message)` - Minimum numeric value
- `max(value, message)` - Maximum numeric value
- `custom(fn, message)` - Custom validation function

**Example:**

```javascript
class User {
    id(db) {
        db.integer().primary().auto();
    }

    name(db) {
        db.string()
          .required('Name is required')
          .minLength(3, 'Name must be at least 3 characters')
          .maxLength(50, 'Name cannot exceed 50 characters');
    }

    email(db) {
        db.string()
          .required('Email is required')
          .email('Must be a valid email address');
    }

    password(db) {
        db.string()
          .required('Password is required')
          .minLength(8, 'Password must be at least 8 characters')
          .maxLength(100);
    }

    username(db) {
        db.string()
          .required()
          .pattern(/^[a-zA-Z0-9_]+$/, 'Username can only contain letters, numbers, and underscores');
    }

    age(db) {
        db.integer()
          .min(18, 'Must be at least 18 years old')
          .max(120, 'Age cannot exceed 120');
    }

    status(db) {
        db.string()
          .custom((value) => {
              return ['active', 'inactive', 'pending'].includes(value);
          }, 'Status must be active, inactive, or pending');
    }
}
```

**Validation Execution:**

Validators run when you assign a value to a row from `.new()` or from a query, and in `insert()` and `bulkCreate()`. They do not run for an object of
your own given to `add()`, nor in `upsert()`, `executeUpdate()` and `bulkUpdate()`:

```javascript
const user = db.User.new();

// ❌ Validation fails immediately
try {
    user.email = 'invalid-email';
} catch (error) {
    console.log(error.message);
    // "Validation failed: Must be a valid email address"
}

// ✅ Valid value accepted
user.email = 'valid@example.com';  // OK

// ❌ Length validation
try {
    user.password = 'short';
} catch (error) {
    console.log(error.message);
    // "Validation failed: Password must be at least 8 characters"
}

// ✅ Valid password
user.password = 'secure-password-123';  // OK

// ❌ Custom validation
try {
    user.status = 'invalid-status';
} catch (error) {
    console.log(error.message);
    // "Validation failed: Status must be active, inactive, or pending"
}

// ✅ Valid status
user.status = 'active';  // OK

// Save (all fields already validated)
await user.save();
```

**Validator Chaining:**

Validators can be chained together:

```javascript
email(db) {
    db.string()
      .required('Email is required')      // ← First validator
      .email('Invalid email format')      // ← Second validator
      .minLength(5, 'Email too short')    // ← Third validator
      .maxLength(100, 'Email too long');  // ← Fourth validator
}
```

**Custom Validation:**

```javascript
discount(db) {
    db.integer()
      .min(0, 'Discount cannot be negative')
      .max(100, 'Discount cannot exceed 100%')
      .custom((value) => {
          // Only allow multiples of 5
          return value % 5 === 0;
      }, 'Discount must be a multiple of 5');
}

// Usage
product.discount = 7;   // ❌ Throws: "Discount must be a multiple of 5"
product.discount = 10;  // ✅ OK
```

**Nullable Fields:**

Required validation respects nullable fields:

```javascript
bio(db) {
    db.string()
      .maxLength(500, 'Bio cannot exceed 500 characters');
    // No .required() = field is optional
}

// Both are valid
user.bio = null;  // ✅ OK (nullable)
user.bio = 'Short bio';  // ✅ OK (with value)
user.bio = 'a'.repeat(501);  // ❌ Throws: "Bio cannot exceed 500 characters"
```

---

## Bulk Operations API

Efficiently create, update, or delete multiple entities in a single operation.

**Available Methods:**
- `context.bulkCreate(entityName, data)` - Create multiple entities
- `context.bulkUpdate(entityName, updates)` - Update multiple entities
- `context.bulkDelete(entityName, ids)` - Delete multiple entities

### bulkCreate(entityName, data)

Create multiple entities efficiently in a batch operation.

**Example:**

```javascript
// Create 5 users at once
const users = await db.bulkCreate('User', [
    { name: 'Alice', email: 'alice@example.com', status: 'active' },
    { name: 'Bob', email: 'bob@example.com', status: 'active' },
    { name: 'Charlie', email: 'charlie@example.com', status: 'inactive' },
    { name: 'Dave', email: 'dave@example.com', status: 'active' },
    { name: 'Eve', email: 'eve@example.com', status: 'pending' }
]);

console.log(users.length);  // 5
console.log(users[0].id);   // 1 (auto-increment IDs assigned)
console.log(users[4].id);   // 5

// Entities are returned in the same order
console.log(users.map(u => u.name));
// ['Alice', 'Bob', 'Charlie', 'Dave', 'Eve']
```

**Performance:**

```javascript
// ❌ SLOW: Multiple individual inserts
for (const data of users) {
    const user = db.User.new();
    user.name = data.name;
    user.email = data.email;
    await user.save();  // Separate database call
}

// ✅ FAST: all rows in one save, so one transaction
await db.bulkCreate('User', users);
```

### bulkUpdate(entityName, updates)

Update multiple entities by their primary keys. Each row can have its own values: rows that set the same columns share one
`UPDATE` per 500, all in one transaction. A row that is not there throws and nothing is changed; pass `{ missing: 'skip' }` as
the third argument to leave it out.

**Example:**

```javascript
// Update multiple users' status
await db.bulkUpdate('User', [
    { id: 1, status: 'inactive' },
    { id: 2, status: 'inactive' },
    { id: 4, status: 'inactive' }
]);

// Verify updates
const user1 = await db.User.findById(1);
console.log(user1.status);  // 'inactive'

// Other fields unchanged
console.log(user1.name);   // Original name preserved
console.log(user1.email);  // Original email preserved
```

**Partial Updates:**

Only the fields you specify are updated:

```javascript
// Update only email for multiple users
await db.bulkUpdate('User', [
    { id: 1, email: 'newemail1@example.com' },
    { id: 2, email: 'newemail2@example.com' }
]);

// name, status, age, etc. remain unchanged
```

### bulkDelete(entityName, ids)

Delete multiple entities by their primary keys.

**Example:**

```javascript
// Delete multiple users by ID
await db.bulkDelete('User', [3, 5, 7]);

// Verify deletion
const user3 = await db.User.findById(3);
console.log(user3);  // null

const remaining = await db.User.toList();
console.log(remaining.length);  // Total users minus 3
```

**Non-Existent IDs:**

Bulk delete handles non-existent IDs gracefully:

```javascript
// Some IDs don't exist
await db.bulkDelete('User', [999, 1000, 1001]);
// ✅ No error thrown - operation completes successfully
```

**Error Handling:**

```javascript
// Empty array throws error
try {
    await db.bulkCreate('User', []);
} catch (error) {
    console.log(error.message);
    // "bulkCreate requires a non-empty array of data"
}

// Invalid entity name throws error
try {
    await db.bulkUpdate('NonExistentEntity', [{ id: 1 }]);
} catch (error) {
    console.log(error.message);
    // "Entity NonExistentEntity not found in context"
}
```

**Lifecycle Hooks:**

`bulkCreate()` runs the hooks of each row. `bulkUpdate()` and `bulkDelete()` run none:

```javascript
class User {
    beforeSave() {
        console.log(`Saving user: ${this.name}`);
    }
}

await db.bulkCreate('User', [
    { name: 'Alice' },
    { name: 'Bob' }
]);
// Console output:
// Saving user: Alice
// Saving user: Bob
```

---

### Migration Methods

In `up()` and `down()`, each with `await this.`:

```javascript
await this.createTable(table.EntityName)
await this.dropTable(table.EntityName)
await this.renameTable({ tableName, newName })
await this.addColumn({ tableName, name, type, nullable, default })
await this.dropColumn({ tableName, name })
await this.renameColumn({ tableName, name, newName })
await this.alterColumn({ tableName, table: { name, type, nullable, default } })
await this.dropNotNull({ tableName, name })        // name may be a list; only NOT NULL changes (1.41.0)
await this.addCheck({ tableName, name, check, checkName })    // a rule of a table that exists (1.60.3)
await this.dropCheck({ tableName, name, check, checkName })
await this.createIndex({ tableName, columnName, indexName, unique, where: { column, isNull: false } })   // where: partial index (1.43.0)
await this.dropIndex({ tableName, indexName })
await this.createCompositeIndex({ tableName, columns, indexName, unique, where })
await this.dropCompositeIndex({ tableName, indexName })
await this.createFullTextIndex({ tableName, columns })
await this.rebuildFullTextIndex({ tableName, columns })   // index rows the table already held (1.43.0)
await this.createGuard({ tableName, name, on, refuseWhen, message })   // refuse writes declaratively (1.42.0); on: ['insert', 'update', 'delete']
await this.dropGuard({ tableName, name })
await this.seed(tableName, data)
await this.bulkSeed(tableName, dataArray)
await this.context.execute(sql, params)            // SQL of your own
```

More about each, and foreign keys: [Schema methods](./docs/MIGRATIONS_GUIDE.md#schema-methods).

## Examples

### Complete CRUD Example

```javascript
import AppContext from './app/models/AppContext.js';

async function demo() {
    const db = new AppContext();

    // CREATE
    const user = db.User.new();
    user.name = 'Alice';
    user.email = 'alice@example.com';
    user.age = 28;
    await db.saveChanges();
    console.log('Created user:', user.id);

    // READ
    const alice = await db.User
        .where(u => u.email == $$, 'alice@example.com')
        .single();
    console.log('Found user:', alice.name);

    // UPDATE
    alice.age = 29;
    await db.saveChanges();
    console.log('Updated age to:', alice.age);

    // DELETE
    db.remove(alice);
    await db.saveChanges();
    console.log('User deleted');

    await db.close();
}

demo();
```

### Pagination Example

```javascript
async function getUsers(db, page = 0, pageSize = 10) {
    const active = db.User.where(u => u.status == $$, 'active');
    const total = await active.count();
    const users = await active
        .orderBy(u => u.created_at)
        .skip(page * pageSize)
        .take(pageSize)
        .toList();

    return {
        users,
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize)
    };
}
```

### Search with Filters

```javascript
async function searchUsers(db, filters) {
    let query = db.User;

    // Apply filters dynamically
    if (filters.name) {
        query = query.where(u => u.name.like($$), `%${filters.name}%`);
    }

    if (filters.minAge) {
        query = query.where(u => u.age >= $$, filters.minAge);
    }

    if (filters.status) {
        query = query.where(u => u.status == $$, filters.status);
    }

    // Add sorting. The name goes into the query as it is, so take it from a list of your own
    const sortField = ['name', 'age', 'created_at'].includes(filters.sortBy) ? filters.sortBy : 'created_at';

    if (filters.sortOrder === 'asc') {
        query = query.orderBy(`u => u.${sortField}`);
    } else {
        query = query.orderByDescending(`u => u.${sortField}`);
    }

    // Add pagination
    if (filters.pageSize) {
        query = query
            .skip((filters.page || 0) * filters.pageSize)
            .take(filters.pageSize);
    }

    return await query.toList();
}
```

### Relationship Example

```javascript
class Author {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    Posts(db) { db.hasMany('Post', 'author_id'); }
}

class Post {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(); }
    content(db) { db.text(); }
    Author(db) { db.belongsTo('Author', 'author_id'); }
}

class BlogContext extends context {
    constructor() {
        super();
        this.env('config/environments');
        this.dbset(Author);
        this.dbset(Post);
    }
}

// Create author with posts
const db = new BlogContext();

const author = db.Author.new();
author.name = 'John Doe';
await db.saveChanges();

const post = db.Post.new();
post.title = 'My First Post';
post.content = 'Hello World!';
post.author_id = author.id;
await db.saveChanges();

// The posts of one author
const posts = await db.Post
    .where(p => p.author_id == $$, author.id)
    .toList();

// All authors with their posts
const authors = await db.Author.include(a => a.Posts).toList();

for (const a of authors) console.log(`${a.name} has ${a.Posts.length} posts`);
```

## Performance Tips

### 1. Use Query Caching Selectively

```javascript
// ✅ GOOD: Cache reference data that rarely changes
const categories = await db.Categories.cache().toList();  // Opt-in caching
const settings = await db.Settings.cache().toList();

// ✅ GOOD: Queries without .cache() are always fresh (safe default)
const user1 = await db.User.findById(123);  // Always DB query (no cache)
const user2 = await db.User.findById(123);  // Always DB query (no cache)

// ✅ GOOD: Cache a list that seldom changes
const closedYears = await db.Year
    .where(y => y.closed == $$, true)
    .cache()
    .toList();

// Monitor cache performance
const stats = db.getCacheStats();
console.log(`Cache hit rate: ${stats.hitRate}`);  // Target: > 70%
```

### 2. Use Bulk Operations

```javascript
// ❌ BAD: Multiple inserts
for (const item of items) {
    const entity = db.Entity.new();
    entity.data = item;
    await db.saveChanges();   // one transaction for each row
}

// ✅ GOOD: One save
for (const item of items) {
    const entity = db.Entity.new();
    entity.data = item;
}
await db.saveChanges();  // one transaction for all
```

### 3. Use Indexes

**Single-column indexes:**

```javascript
class User {
    email(db) {
        db.string().index();  // Single column
    }
}
```

**Composite indexes for multi-column queries:**

```javascript
class Order {
    user_id(db) { db.integer(); }
    status(db) { db.string(); }
    created_at(db) { db.timestamp(); }

    static compositeIndexes = [
        // For: WHERE user_id = ? AND status = ?
        ['user_id', 'status'],

        // For: WHERE status = ? ORDER BY created_at
        ['status', 'created_at']
    ];
}
```

**Best practices:**
- Index foreign keys for join performance
- Use composite indexes for queries with multiple WHERE conditions
- Column order matters: most selective (filtered) columns first
- Don't over-index - each index adds write overhead
- Primary keys are automatically indexed

### 4. Limit Result Sets

```javascript
// ✅ GOOD: Limit results
const recentUsers = await db.User
    .orderByDescending(u => u.created_at)
    .take(100)
    .toList();

// ❌ BAD: Load everything
const allUsers = await db.User.toList();
```

### 5. Use Connection Pooling (PostgreSQL)

```javascript
this.env({
    type: 'postgres',
    max: 20,  // Pool size
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2000
});
```

## Security

### SQL Injection Protection

MasterRecord uses **parameterized queries throughout** to prevent SQL injection:

```javascript
// ✅ SAFE: Parameterized
const user = await db.User.where(u => u.name == $$, userInput).single();

// ❌ UNSAFE: Never do this
// const query = `SELECT * FROM User WHERE name = '${userInput}'`;
```

All operations use parameterized queries:
- SELECT queries
- INSERT operations
- UPDATE operations
- DELETE operations
- IN clauses
- LIKE patterns

### Pagination is validated

`LIMIT` / `OFFSET` can't be parameterized, so `.take()` / `.skip()` validate their input — a non-negative integer (or a clean numeric string) is accepted; anything else (e.g. a value that tries to smuggle extra SQL in after the number) throws before it can reach the SQL string. Give a missing value a default: `take(undefined)` throws (1.55.0).

```javascript
await db.User.take(req.query.limit ?? 20).skip(req.query.offset ?? 0).toList();
```

### Atomic writes

`saveChanges()` wraps all tracked inserts/updates/deletes in a single transaction on **every** engine (SQLite, MySQL, Postgres). A mid-batch failure rolls the whole batch back — you never get partial data.

### Transport encryption (production)

MySQL and Postgres connect in **plaintext unless you provide an `ssl` option** in your environment config. Enable TLS for any non-local database (MasterRecord never disables certificate verification for you). See the full guide:

👉 **[docs/SECURITY.md](./docs/SECURITY.md)** — parameterization, the safe raw-SQL path (`ctx.query(sql, params)`) vs. the verbatim `.raw()` hatch, TLS setup, credentials, and schema-identifier caveats.

### Input Validation

While SQL injection is prevented, always validate business logic:

```javascript
// Validate input before querying
async function getUser(userId) {
    if (!Number.isInteger(userId) || userId <= 0) {
        throw new Error('Invalid user ID');
    }

    return await db.User.findById(userId);
}
```

## Troubleshooting

### PostgreSQL Connection Issues

```bash
# Error: Cannot find module 'pg'
npm install pg

# Error: Connection refused
# Check PostgreSQL is running: sudo service postgresql status

# Error: Database does not exist
createdb myapp

# Error: Authentication failed
# Check pg_hba.conf and user permissions
```

### MySQL Connection Issues

```bash
# Error: Server requested authentication using caching_sha2_password, which needs the server's RSA public key
# See docs/SECURITY.md, "MySQL without TLS"

# Error: ER_ACCESS_DENIED_ERROR
# Check user permissions
GRANT ALL PRIVILEGES ON myapp.* TO 'user'@'localhost';
```

### Migration Issues

```bash
# Cannot find context file
# Ensure you're running from project root
cd /path/to/project
masterrecord update-database AppContext

# No migrations found
# The files are in db/migrations beside the context file
ls app/models/db/migrations/

# Type errors in migration
# Check entity definitions match database types
```

### Common Errors

```javascript
// Error: "expected N value(s) for parameter placeholders, but received M"
// Solution: Match placeholder count with parameters
db.User.where(u => u.age > $$ && u.status == $$, 25, 'active');
//         Two $$ placeholders         ↑    ↑  Two parameters

// Error: "Entity User column name is a required Field"
// Solution: the field is notNullable(), so give it a value before saveChanges()
user.name = null;

// Error: "'email' in the condition 'u.email == email' is no value": write $$ and pass the variable
db.User.where(u => u.email == email);         // ❌
db.User.where(u => u.email == $$, email);     // ✅
```

An empty list in `$$.includes(u.id)` or `u.id.any($$)` matches no row. More messages and their reasons: [Troubleshooting guide](./docs/TROUBLESHOOTING.md).

## Guides

- [Methods reference](./docs/METHODS_REFERENCE.md): every method, the column types and the environment settings
- [Change tracking and context lifetime](./docs/CHANGE_TRACKING_AND_CONTEXT_LIFETIME.md): one context for each request, pools, transactions
- [belongsTo and foreign keys](./docs/belongsTo-relationships.md)
- [Lists of values with `$$.includes()`](./docs/INCLUDES_CLARIFICATION.md)
- [Active Record](./docs/ACTIVE_RECORD_PATTERN.md) and [detached entities](./docs/DETACHED_ENTITIES_GUIDE.md)
- [Migrations](./docs/MIGRATIONS_GUIDE.md)
- [Full-text search](./docs/FULL_TEXT_SEARCH.md)
- [Query caching](./docs/QUERY_CACHING_GUIDE.md)
- [PostgreSQL setup](./docs/POSTGRESQL_SETUP.md), with transactions on the driver itself
- [Security](./docs/SECURITY.md)
- [Troubleshooting](./docs/TROUBLESHOOTING.md)
- [Comparison with Entity Framework Core](./docs/EF_CORE_GAP_ANALYSIS.md)

## Changelog

See [CHANGES.md](./CHANGES.md) for the full version history.

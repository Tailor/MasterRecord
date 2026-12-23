# PostgreSQL Setup for MasterRecord

How to use PostgreSQL with MasterRecord.

## Installation

```bash
npm install masterrecord
```

The PostgreSQL driver `pg` is installed with it. MasterRecord is an ES module: use `import`, not `require()`.

## Basic Setup

### 1. Define Entities

An entity is a class with one method for each column:

```javascript
// models/User.js
class User {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().notNullable(); }
    email(db) { db.string().notNullable(); }
    age(db) { db.integer(); }          // may be null
    status(db) { db.string(); }
    created_at(db) { db.string(); }    // an ISO 8601 date, see "Date/Time" below
}

export default User;
```

### 2. Define the Context

```javascript
// models/AppContext.js
import context from 'masterrecord/context';
import User from './User.js';

class AppContext extends context {
    constructor() {
        super();

        this.env({
            type: 'postgres',  // or 'postgresql'
            host: 'localhost',
            port: 5432,
            database: 'your_database',
            user: 'your_user',
            password: 'your_password',      // required, an empty one is refused
            max: 20,                        // Maximum pool size
            idleTimeoutMillis: 30000,       // Idle connection timeout
            connectionTimeoutMillis: 2000,  // Connection timeout
            ssl: false                      // or the `ssl` options of the pg driver
        });

        this.dbset(User);
    }
}

export default AppContext;
```

```javascript
const db = new AppContext();  // the first query waits for the connection
```

To keep passwords out of the code, use [environment files](../readme.md#environment-files). To create the tables, use migrations: see the [Migrations Guide](MIGRATIONS_GUIDE.md). For a test or a prototype, `await db.database.ensureCreated()` creates all tables in an empty database.

### 3. Query with Parameterized Placeholders

MasterRecord automatically handles PostgreSQL's `$1, $2, $3...` placeholder format:

```javascript
// Single parameter
const user = await db.User
    .where(u => u.email == $$, 'john@example.com')
    .single();

// Multiple parameters
const users = await db.User
    .where(u => u.age > $$ && u.status == $$, 25, 'active')
    .toList();

// OR conditions
const results = await db.User
    .where(u => u.status == $$ || u.status == null, 'active')
    .toList();
```

### 4. Insert Records

```javascript
const newUser = db.User.new();
newUser.name = 'Jane Smith';
newUser.email = 'jane@example.com';
newUser.age = 28;
newUser.created_at = new Date().toISOString();

// Save to database
await db.saveChanges();

// ID is available after saveChanges()
console.log(newUser.id); // PostgreSQL auto-increment ID
```

### 5. Update Records

```javascript
const user = await db.User
    .where(u => u.id == $$, 123)
    .single();

user.age = 30;
await db.saveChanges();
```

### 6. Delete Records

```javascript
const user = await db.User.findById(123);
db.remove(user);
await db.saveChanges();
```

## Advanced Features

### Schemas (multi-schema / search_path)

By default MasterRecord uses the connection's default `search_path` (typically `public`). To put your tables in a specific Postgres schema — for multi-tenant deployments, or when your tables don't live in the default schema — set `schema` (or `searchPath`) in the connection config:

```javascript
this.env({
    type: 'postgres',
    host: 'localhost',
    database: 'your_database',
    user: 'your_user',
    password: 'your_password',
    schema: 'tenant1',          // tables created/queried in "tenant1"
    // or, for an explicit list (first entry is where new tables are created):
    // searchPath: 'tenant1,public'
});
```

How it works:
- The schema is applied to **every pooled connection** via libpq's `search_path` startup option, so introspection, migrations (DDL), and runtime queries all resolve to it — no per-query schema qualification needed.
- **Connection pools are keyed by schema.** Two contexts pointed at the same database but different schemas get **separate** pools, so one context's `search_path` can never bleed into another's.
- On connect, MasterRecord runs `CREATE SCHEMA IF NOT EXISTS "<schema>"`, so a fresh deploy self-creates the schema before any table is created in it.
- `schema: 'x'` expands to a search_path of `x,public` (so shared objects in `public` remain reachable). Use `searchPath` to control the full list/order.
- With `public` in the list, a table of the same name in `public` counts as existing: it is not created in your schema, and the context reads and writes the one in `public`. When both schemas have the same tables, name only yours: `searchPath: 'tenant1'`.

Identifiers are validated (letters, digits, underscore; not starting with a digit) — an invalid schema name throws at connect rather than being interpolated into SQL.

> Do not use [`.cache()`](QUERY_CACHING_GUIDE.md#limits) when one process has contexts for several schemas: the query cache does not tell them apart.

### Transactions

`saveChanges()` is one transaction by itself. To put more into one, use `transaction()` of the context:

```javascript
const userId = await db.transaction(async () => {
    const user = db.User.new();
    user.name = 'Bob';
    user.email = 'bob@example.com';
    await db.saveChanges();

    await db.User.where(u => u.id == $$, user.id).executeUpdate({ status: 'verified' });

    return user.id;
});
```

When the function throws, everything in it is undone. See [Transactions](../readme.md#transactions) in the readme.

You can also work with the driver itself. This opens a pool of its own, so it is not part of a context's transaction:

```javascript
import PostgresSyncConnect from 'masterrecord/postgresSyncConnect';

const connection = new PostgresSyncConnect();
await connection.connect(config);  // the same settings as above

const result = await connection.transaction(async (client) => {
    // Insert
    const userResult = await client.query(
        'INSERT INTO "User" (name, email) VALUES ($1, $2) RETURNING id',
        ['Bob', 'bob@example.com']
    );

    // Update
    await client.query(
        'UPDATE "User" SET status = $1 WHERE id = $2',
        ['verified', userResult.rows[0].id]
    );

    return userResult.rows[0].id;
});
```

In your own SQL, write table names in double quotes: MasterRecord creates them with upper-case letters, and without quotes PostgreSQL reads `User` as its own word `user`.

### IN Clauses with .any()

```javascript
// Array parameter
const users = await db.User
    .where(u => u.id.any($$), [1, 2, 3, 4, 5])
    .toList();

// Comma-separated string (auto-splits)
const more = await db.User
    .where(u => u.id.any($$), '10,20,30,40')
    .toList();
```

### Array Filtering with .includes()

```javascript
const categories = ['javascript', 'node', 'postgres'];
const posts = await db.Post
    .where(p => $$.includes(p.category), categories)
    .toList();
```

It gives the same SQL as `.any()`. See [.includes() Syntax Clarification](INCLUDES_CLARIFICATION.md).

### Find by Primary Key

```javascript
// Convenience method - auto-detects primary key
const user = await db.User.findById(123);

// Finds the same row:
const same = await db.User
    .where(u => u.id == $$, 123)
    .single();
```

### Pagination

```javascript
// Skip 20, take 10
const users = await db.User
    .orderBy(u => u.created_at)
    .skip(20)
    .take(10)
    .toList();

// PostgreSQL generates: LIMIT 10 OFFSET 20
```

### Joins

`join()` takes the other table, the column on each side, and with `pick()` the columns you want:

```javascript
const userPosts = await db.User
    .join(db.Post, u => u.id, p => p.user_id)
    .where(u => u.id == $$, 123)
    .pick(u => u.name, { title: p => p.title })
    .toList();
// [{ name: 'Jane Smith', title: 'First post' }, …]
```

`Post` must declare `user_id` as a field of its own. When it has only a `belongsTo()` for it, see [belongsTo Relationships](belongsTo-relationships.md#pattern-2-read-operations-accessing-foreign-keys).

### NULL Handling

```javascript
// Find users with no email
const noEmail = await db.User
    .where(u => u.email == null)
    .toList();

// Find users with an email AND no age
const noAge = await db.User
    .where(u => u.email != null)
    .and(u => u.age == null)
    .toList();
```

## Connection Management

### Health Check

```javascript
const health = await db.healthCheck();

if (health.healthy) {
    console.log('Server time:', health.serverTime);
    console.log('PostgreSQL version:', health.version);
    console.log('Pool size:', health.poolSize);
    console.log('Idle connections:', health.idleCount);
} else {
    console.log('Not reachable:', health.error);
}
```

`await db.canConnect()` gives only `true` or `false`.

### Connection Info

With a `PostgresSyncConnect` of your own:

```javascript
const info = connection.getConnectionInfo();
console.log(`Connected to ${info.database} at ${info.host}:${info.port}`);
console.log(`Max connections: ${info.maxConnections}`);
```

### Close Connection

```javascript
await db.close();                 // at the end of a request or job: the pool stays open for the next context
await AppContext.closeAll();      // when the program ends: closes every pool

await connection.close();         // a PostgresSyncConnect of your own
```

Contexts with the same settings share one pool. An idle pool closes after `MR_POOL_IDLE_MS` milliseconds (60000 by default).

## Placeholder Syntax Reference

MasterRecord uses double dollar signs (`$$`) for placeholders that get converted to PostgreSQL format:

| MasterRecord Syntax | PostgreSQL SQL | Parameters |
|---------------------|----------------|------------|
| `.where(u => u.id == $$, 5)` | `WHERE u."id" = $1` | `[5]` |
| `.where(u => u.age > $$ && u.status == $$, 25, 'active')` | `WHERE u."age" > $1 AND u."status" = $2` | `[25, 'active']` |
| `.where(u => u.status == $$ \|\| u.status == null, 'active')` | `WHERE (u."status" = $1 OR u."status" IS null)` | `['active']` |
| `.where(u => u.id.any($$), [1,2,3])` | `WHERE u."id" IN ($1, $2, $3)` | `[1, 2, 3]` |

A single `$` still works in place of `$$`, for older code.

## Field Transformers

Custom serialization for complex types:

```javascript
class Post {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(); }
    category(db) { db.string(); }
    user_id(db) { db.integer(); }
    tags(db) {
        db.text().transform({
            // Array → JSON string
            toDatabase: (value) => Array.isArray(value) ? JSON.stringify(value) : value,
            // JSON string → Array
            fromDatabase: (value) => typeof value === 'string' ? JSON.parse(value) : value
        });
    }
}

// Use as array in code
const post = db.Post.new();
post.title = 'First post';
post.tags = ['javascript', 'postgres', 'node'];
await db.saveChanges();

// Stored as: '["javascript","postgres","node"]'
// Retrieved as: ['javascript', 'postgres', 'node']
```

`text()` has no length limit. `string()` is `VARCHAR(255)` on PostgreSQL, and a longer value is refused.

## Performance Tips

1. **Use Connection Pooling**: Adjust `max` pool size based on your needs
2. **Parameterized Queries**: Always use `$$` placeholders (automatic SQL injection protection)
3. **Indexes**: Create indexes on frequently queried columns
4. **Pagination**: Use `.skip()` and `.take()` for large result sets
5. **Transactions**: Group related operations in transactions

## Common Issues

### Issue: "Cannot find package 'pg'"
**Solution**: `pg` comes with `masterrecord`. Run `npm install` again

### Issue: "Connection refused"
**Solution**: Ensure PostgreSQL is running on the specified host/port

### Issue: "database does not exist"
**Solution**: Create the database first, with SQL or with `masterrecord ensure-database AppContext` (after `masterrecord enable-migrations AppContext`):
```sql
CREATE DATABASE your_database;
```

### Issue: "password authentication failed"
**Solution**: Check your credentials and pg_hba.conf settings

### Issue: "too many clients"
**Solution**: Reduce `max` pool size or increase PostgreSQL's max_connections

## Migration from MySQL/SQLite

Key differences when migrating to PostgreSQL:

1. **Placeholder Format**:
   - MySQL/SQLite: `?`
   - PostgreSQL: `$1, $2, $3...`
   - MasterRecord handles this automatically with `$$`

2. **Auto-increment**:
   - MySQL: `AUTO_INCREMENT`
   - PostgreSQL: `SERIAL` or `BIGSERIAL`
   - MasterRecord uses `.auto()` for both

3. **Boolean Type**:
   - SQLite: 0/1
   - PostgreSQL: true/false
   - MasterRecord handles type coercion. In a condition, pass the value: `u => u.active == $$, true`

4. **Date/Time**:
   - Temporal types (`date`/`time`/`datetime`/`timestamp`) are stored as `TEXT`
     on **every** engine (SQLite, MySQL, PostgreSQL) for cross-engine portability
   - Use `string()` with ISO 8601 text (`new Date().toISOString()`): it is stored
     as you write it, and sorts and compares by time. Do not give a new row a
     `Date` object: it is saved as `NULL`
   - A `datetime()` column on PostgreSQL stores a new row's value with the offset
     of the server's time zone (`2026-07-01T08:00:00.000-04:00`), and an updated
     one as you write it, so comparing and sorting such a column gives wrong
     results
   - `created_at` and `updated_at` get the current time (milliseconds as text)
     when a new row has none. On PostgreSQL this needs a `string()` or `bigint()`
     column: a `datetime()` one refuses it

5. **RETURNING Clause**:
   - PostgreSQL gives the new key only with `RETURNING id`
   - MasterRecord adds this automatically

6. **Numbers**:
   - `bigint()` and `decimal()` columns come back as strings (`'12.5'`), because
     a JavaScript number cannot hold every value

7. **LIKE**:
   - `.like()` tells upper and lower case apart on PostgreSQL. Use `.ilike()`

## Testing

MasterRecord's own tests run on SQLite, and also on PostgreSQL when you give them a server. In a checkout of the repository:

```bash
docker compose -f docker-compose.test.yml up -d
export MR_TEST_PG_URL=postgres://mr:mrpw@127.0.0.1:5432/masterrecord_test
npm test
```

## Version Compatibility

- **Node.js**: 22.12+
- **pg (node-postgres)**: 8.22+, installed with MasterRecord
- **PostgreSQL Server**: tested with 16. [Full-text indexes](FULL_TEXT_SEARCH.md) need 11 or later, computed columns 12 or later

## Complete Example

```javascript
import context from 'masterrecord/context';

class User {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string().notNullable(); }
    email(db) { db.string().notNullable(); }
    age(db) { db.integer(); }
}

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
            max: 20
        });
        this.dbset(User);
    }
}

async function main() {
    const db = new AppContext();

    // Create the tables (only in an empty database)
    await db.database.ensureCreated();

    // Create
    const newUser = db.User.new();
    newUser.name = 'Alice';
    newUser.email = 'alice@example.com';
    newUser.age = 25;
    await db.saveChanges();

    // Read
    const user = await db.User.findById(newUser.id);
    console.log(user.name); // "Alice"

    // Update
    user.age = 26;
    await db.saveChanges();

    // Query
    const adults = await db.User
        .where(u => u.age >= $$, 18)
        .orderBy(u => u.name)
        .toList();
    console.log(adults.length);

    // Delete
    db.remove(user);
    await db.saveChanges();

    await db.close();
    await AppContext.closeAll();
}

await main();
```

## Support

For issues or questions:
- GitHub: [MasterRecord Issues](https://github.com/Tailor/MasterRecord/issues)
- Documentation: [readme](../readme.md) and [Methods Reference](METHODS_REFERENCE.md)

## License

MIT License - see the [LICENSE](../LICENSE) file for details

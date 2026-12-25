# MasterRecord Troubleshooting Guide

This guide covers common issues and potential pitfalls when using MasterRecord.

- [Navigation Properties vs Regular Properties](#navigation-properties-vs-regular-properties)
- [Errors and surprises in queries](#errors-and-surprises-in-queries)
- [Errors and surprises in writes](#errors-and-surprises-in-writes)
- [Errors when tables are created](#errors-when-tables-are-created)
- The other sections have the message of the error as their title.

## Navigation Properties vs Regular Properties

### Understanding the Difference

MasterRecord provides **two different ways** to access related entities, and mixing them causes bugs.

#### 1. Navigation Properties (Lazy Loading)

A navigation property is a relation that the entity class declares, under the name it has there:

```javascript
class User {
    id(db)   { db.integer().primary().auto(); }
    Auth(db) { db.hasOne('Auth').nullable(); }   // the navigation property is user.Auth
}

// Reading it triggers lazy loading
const auth = await user.Auth;  // Executes a database query
```

**How it works:**
- MasterRecord looks up the entity definition in your context
- Executes a SQL query to load the related record
- Returns a **Promise** that must be awaited. Once it is loaded, by `await` or by `include()`, `user.Auth` is the row itself (or `null`)
- Defined in your entity's relationship configuration (hasOne, hasMany, belongsTo)

#### 2. Regular Properties (Direct Access)

When you put an object on an entity under a name that the class does not declare, it is an ordinary property:

```javascript
// Any name the class does not declare
user.auth = someAuthObject;  // lowercase: not the relation Auth

// Access directly - no query, just returns the object
console.log(user.auth.password_hash);  // Immediate access
```

### Common Bug: Mixing Both Approaches

**❌ THIS CAUSES BUGS:**

```javascript
// In authService.js - attaching as regular property (lowercase)
async findAuthByEmail(email, context) {
    var user = await context.User
        .where(r => r.email == $$, email)
        .single();

    var auth = await context.Auth
        .where(a => a.user_id == $$, user.id)
        .single();

    // Attaching as lowercase regular property
    user.auth = auth;
    return user;
}

// In credentialsController.js - reading the relation (Auth)
async login(req) {
    var authObj = await req.authService.authenticate(email, password, req.userContext);

    // ❌ BUG: Auth is the relation, and it is not loaded!
    authObj.user.Auth.temp_access_token = refreshToken;  // Returns Promise, not auth object!
    await req.userContext.saveChanges();  // Doesn't save - the value was set on the Promise
}
```

**What happens:**
1. `findAuthByEmail()` attaches auth as `user.auth` (lowercase regular property)
2. `credentialsController` tries to access `user.Auth` (the relation)
3. MasterRecord finds `Auth` declared as a relation that is not loaded
4. It executes a lazy loading query and returns a Promise
5. The Promise isn't awaited, so you get `undefined` or the Promise object itself
6. Your data doesn't save, properties return undefined, bcrypt fails with "Illegal arguments"

### Solutions

#### Option 1: Use Regular Properties (Recommended when entity already loaded)

**✅ CORRECT:**

```javascript
// Attach as lowercase regular property
user.auth = auth;

// Access as lowercase regular property
authObj.user.auth.temp_access_token = refreshToken;
authObj.user.auth.login_counter = authObj.user.auth.login_counter + 1;
await req.userContext.saveChanges();
```

**Benefits:**
- ✅ No extra database queries
- ✅ Synchronous access
- ✅ More performant

**Use when:**
- You've already loaded the related entity with an explicit query
- You want direct access without database overhead
- You need synchronous property access

#### Option 2: Use Navigation Properties with Await (When you want lazy loading)

**✅ CORRECT:**

```javascript
// Access navigation property with await
const auth = await authObj.user.Auth;  // Must await!
auth.temp_access_token = refreshToken;
auth.login_counter = auth.login_counter + 1;
await req.userContext.saveChanges();
```

**Benefits:**
- ✅ Automatic loading of related entities
- ✅ Works without manual queries

**Drawbacks:**
- ❌ One more database query for each row, the first time you read the relation
- ❌ Must remember to await
- ❌ Async only

**Use when:**
- You want lazy loading behavior
- You haven't already loaded the related entity
- You're okay with the extra database query

#### Option 3: Load the relation with the rows

**✅ CORRECT:**

```javascript
const user = await context.User.where(r => r.email == $$, email).include(r => r.Auth).single();
user.Auth.temp_access_token = refreshToken;   // no await: it is loaded
await context.saveChanges();
```

**Use when:** you read many rows and need the relation of each. There is one more query for the relation, not one for each row.

### Best Practice: Be Consistent

The key is **consistency** - pick one approach per relationship and stick with it:

```javascript
// Good: Explicit loading + regular properties
async findAuthByEmail(email, context) {
    const user = await context.User.where(r => r.email == $$, email).single();
    const auth = await context.Auth.where(a => a.user_id == $$, user.id).single();
    user.auth = auth;  // lowercase
    return user;
}

// Access consistently with lowercase
authObj.user.auth.temp_access_token = refreshToken;  // lowercase
```

OR

```javascript
// Good: Let navigation properties do the work
async findAuthByEmail(email, context) {
    const user = await context.User.where(r => r.email == $$, email).single();
    // Don't manually load auth - let navigation property handle it
    return user;
}

// Access with await
const auth = await authObj.user.Auth;
auth.temp_access_token = refreshToken;
```

### Real-World Example: Authentication Bug

This bug was found in a production authentication system where login succeeded but immediately redirected back to the login page.

**The Problem:**
```javascript
// authService.js - Line 306
user.auth = auth;  // Attaching as lowercase

// credentialsController.js - Line 287-288
authObj.user.Auth.temp_access_token = refreshToken;  // ❌ The relation, not loaded!
await req.userContext.saveChanges();
```

**What happened:**
1. JWT token was generated correctly
2. `authObj.user.Auth.temp_access_token = refreshToken` didn't actually save the token
3. It set the property on a Promise object instead of the auth entity
4. Database query `WHERE temp_access_token = ?` returned no results
5. `currentUser()` check failed
6. User was redirected back to login

**The Fix:**
```javascript
// credentialsController.js - Line 287-288
authObj.user.auth.temp_access_token = refreshToken;  // ✅ lowercase matches attachment
authObj.user.auth.login_counter = authObj.user.auth.login_counter + 1;
await req.userContext.saveChanges();  // Now it actually saves!
```

### Debugging Tips

If you're seeing any of these symptoms:
- Properties returning `undefined` when you know they exist in the database
- `bcrypt.compareSync()` failing with "Illegal arguments: string, undefined"
- Data not saving when you call `saveChanges()`
- `[object Promise]` appearing in logs instead of actual values
- Queries executing successfully but entities seem empty

**Check for navigation property mismatches:**

1. Add debug logging:
```javascript
console.log('Type of user.Auth:', typeof user.Auth);
console.log('Is Promise?', user.Auth instanceof Promise);
console.log('Value:', user.Auth);
```

2. Look for:
   - A relation (`user.Auth`, `auth.User`) read without `await` or `include()`
   - An object put on one name and read from another
   - Accessing navigation properties in non-async contexts

3. Fix by:
   - Reading the name you put the object on
   - OR using `await` or `include()` for the relation
   - OR explicitly loading entities instead of relying on lazy loading

### Additional Examples

#### Creating New Entities with Relationships

Put the new row on the relation. Both are saved, in the right order, and the relation is loaded, so you can read it without `await`:

```javascript
const user = context.User.new();
const auth = new Auth();
user.Auth = auth;
auth.password_hash = bcrypt.hashSync(password, salt);
await context.saveChanges();

user.Auth.temp_access_token = refreshToken;   // the same row as auth
await context.saveChanges();
```

#### Working with Loaded Entities

```javascript
// Load user from database
const user = await context.User.where(r => r.id == $$, userId).single();

// ✅ Option 1: Explicitly load and attach
const auth = await context.Auth.where(a => a.user_id == $$, user.id).single();
user.auth = auth;  // lowercase
console.log(user.auth.password_hash);  // Direct access

// ✅ Option 2: Use navigation property with await
const auth = await user.Auth;
console.log(auth.password_hash);

// ❌ DON'T MIX:
user.auth = await context.Auth.where(a => a.user_id == $$, user.id).single();
console.log(user.Auth.password_hash);  // Wrong! This is the relation, and it is not loaded
```

## Summary

- **Navigation properties** (declared as a relation in the class) = lazy loading = returns Promise = must await, unless they are loaded
- **Regular properties** (any other name) = direct access = immediate value
- **Never mix them** - be consistent in how you attach and access related entities
- **When in doubt**, load the relation with `include()`
- **Add debug logging** to catch Promise objects being treated as entities

This pattern is consistent throughout MasterRecord and applies to all relationship types: `hasOne`, `hasMany`, `belongsTo`, `hasManyThrough` and `manyToMany`.

---

## Errors and surprises in queries

| What you see | Why, and what to do |
|---|---|
| `Cannot have inner functions unless its a like, ilike or any call` | A condition is read as text and turned into SQL; it never runs as JavaScript, so `u.name.startsWith('A')` or `u.email.trim()` cannot work (`u.email.toLowerCase()` does since 1.62.0). Use `ilike($$)` to ignore case, `like($$)` with `'A%'`, or prepare the value before the query. See [what a condition can hold](./METHODS_REFERENCE.md#lambda-expression-functions) |
| `expected 1 value(s) for parameter placeholders, but received 0` | Every `$$` needs its value after the condition: `where(u => u.id == $$, id)` |
| `no such column: x` | The condition names a field that the class does not declare |
| `include() loads the whole relation 'Posts' and takes no condition…` (1.54.1) | Read the related rows with a query of their own, or give the entity a [query filter](./CHANGE_TRACKING_AND_CONTEXT_LIFETIME.md#global-query-filters-efs-hasqueryfilter) |
| `to include 'Posts', the query must read Author.id too` (1.54.1) | `select()` left out the key that connects the two tables. Add it to `select()` |
| `join('author_id') — 'author_id' is not a column of Post`, and the same from `groupBy()` | Use the name of the relation there: `p => p.Author`. See [Names of a foreign key](./METHODS_REFERENCE.md#names-of-a-foreign-key) |
| `another query was started from the same variable before this one was asked` (1.56.0) | Ask the first query before you start the second, or start each with `context.X.where(…)`. See [Using a query more than once](./METHODS_REFERENCE.md#using-a-query-more-than-once) |
| `MySQL has no FULLTEXT index on exactly the columns this search names` (1.56.0) | MySQL needs an index for each choice of columns. See [Searching some of the columns](./FULL_TEXT_SEARCH.md#searching-some-of-the-columns) |
| `this search names a column that is not in the full-text index`, or `'x' is not a column of the full-text index` (1.56.0) | Leave the column out of `in`, or make the index again with it. On SQLite it can also be the text of the search: `auth-login` reads like a filter. `prefix: true` takes the text as plain words |
| An error from `orderBy()` or `orderByDescending()` | It takes a lambda or the name of one column: `orderBy(u => u.name)`, `orderBy('name')` (1.55.0). Check a name that comes from a request against a list of your own |
| `'mail' in the condition 'u.email == mail' is no value` | A variable in a condition is only the text of its name. Use `$$` and pass the variable: `where(u => u.email == $$, mail)`. Before 1.55.0 such a condition found no rows, without an error |
| No rows, although there are some | An empty list in `any($$)` finds none. A query filter may also leave them out: compare with `ignoreQueryFilters()` |
| `This context is closed` | Something is read or saved after `close()`, often because an `await` is missing before it. Make a new context, or close it later |

## Errors and surprises in writes

| What you see | Why, and what to do |
|---|---|
| Changes are not saved, and there is no error | The row was read with `asNoTracking()` and `saveChanges()` does not look at it: call `row.save()` or `attach(row)`. Or another context read it. See [DETACHED_ENTITIES_GUIDE.md](./DETACHED_ENTITIES_GUIDE.md). Or `saveChanges()` ran without `await` |
| A date is `NULL` after an insert, or dates sort wrongly | Before 1.55.0 an insert did not store a `Date` object, and PostgreSQL and MySQL kept some dates in local time. Update, and convert the old rows: see [CHANGES.md](../CHANGES.md) |
| `Expected integer, got a Date` | A `Date` goes into a `date()`, `datetime()`, `timestamp()`, `time()` or `string()` column. In a `bigint()` one, store `date.getTime()` |
| `Property 'meta' … contains an Object, expected a scalar value`, or `Too few parameter values were provided` in an update | A `json()` column takes text: `JSON.stringify(value)`. Reading gives the object on PostgreSQL and MySQL, and the text on SQLite. `db.owned()` takes and gives an object on all three |
| `Entity User column Auth is a required Field` | A `hasOne()` or `belongsTo()` is required. Add `.nullable()` when there may be none |
| `'User' is an unsaved User; save it first or pass its key` | `insert()` writes one table. Save the parent first, or use `new()` with `saveChanges()`, which saves both |
| `ConcurrencyError` | Another writer changed or deleted the row. See [Optimistic concurrency](./CHANGE_TRACKING_AND_CONTEXT_LIFETIME.md#optimistic-concurrency-efs-concurrency-tokens) |
| Nothing goes on inside `transaction(fn)` | `fn` waits for a save that other code makes on the same connection, and that save waits for the transaction. Call the save from `fn`, or do not wait for it there (1.54.0) |

## Errors when tables are created

| What you see | Why, and what to do |
|---|---|
| `duplicate column name: author_id` | Before 1.55.0, a class that declares `author_id` and also `belongsTo('Author', 'author_id')` got the column twice. Now it is one column, as `author_id` declares it |
| `Cannot add a NOT NULL column with default value NULL` | `addColumn()` without `nullable: true` makes a NOT NULL column, and the table has rows. Add `nullable: true` or a `default` |
| `Can't DROP 'idx_…'; check that column/key exists` | MySQL, before 1.59.0: the migration drops a column and then its index, which went with the column. Update masterrecord and run `update-database` again. If it then says `Duplicate key name`, drop that index first: the failed run made it already |
| A unique index with `where` refuses rows it should allow | Before 1.55.0, `createTable()` made an index declared on the context or the class without its `where`. The table keeps that index until a migration drops it and makes it again. See [Partial indexes](./MIGRATIONS_GUIDE.md#partial-indexes-a-declarative-where-1430) |

---

## "Cannot read properties of undefined (reading 'set')" on FK assignment

If you see this error setting a foreign-key column on a loaded entity:

```javascript
const step = await ctx.Step.findById(1);
step.run_id = 'run_beta';  // ← TypeError before v1.1.3
await step.save();
```

**Cause:** before v1.1.3, the entity tracker's setter dereferenced `__entity['run_id'].set` without a null guard. The `belongsTo('Run')` definition only registers the navigation property `Run` (with `foreignKey: 'run_id'`) — there is no `run_id` field on `__entity`, so `__entity['run_id']` is `undefined` and accessing `.set` on it threw.

**Fix:** upgrade to **v1.1.3 or later**. Both `step.Run = id` and `step.run_id = id` are now safe and produce identical persisted state.

If you can't upgrade, the workaround is to use the navigation property: `step.Run = id`, or to send the SQL yourself with `ctx.execute()`.

---

## A column added by migration isn't seen by `.new()` until I restart Node

If you add a column via a migration, update the entity class to declare it, and assignments to the new field still don't track:

```javascript
// 1. Migration adds `step.created_at`
// 2. You add `created_at(db) { db.string(); }` to Step.js
// 3. Without restarting Node:
const step = ctx.Step.new();
step.created_at = String(Date.now());  // ← stored as a plain JS prop, INSERT misses it
```

**Cause:** Node ESM module cache is process-lifetime. The context built `__entity` from the Step class *as it was when the process started*. Editing Step.js doesn't update the in-memory class — and therefore doesn't update `__entity`.

**Fix:** restart the Node process. There is no library-level fix; this is how Node module loading works.

Until restart, the workaround is to set the field via the engine-agnostic raw escape hatch: `await ctx.execute('INSERT INTO Step (...) VALUES (?, ?)', [...])` (`$1, $2` on PostgreSQL). A query reads only the columns that the class declares.

---

## `Server requested authentication using caching_sha2_password, which needs the server's RSA public key` (MySQL)

A user with a password signs in without TLS, and `mysql2` 3.26.0 or later does not take the server's key by itself. It often shows after the MySQL
server restarted, because the server then no longer remembers who signed in. Set `ssl`; for a database on your own computer,
`"allowPublicKeyRetrieval": true` is enough. See [Security › MySQL without TLS](./SECURITY.md#mysql-without-tls).

---

## `TypeError: ctx.db.prepare is not a function` (MySQL / Postgres)

`ctx.db` is the **raw, engine-specific driver**. On SQLite it's a better-sqlite3 database (which has `.prepare()/.get()/.run()/.all()`); on MySQL it's a mysql2 pool and on Postgres a pg pool — neither has `.prepare()`. Code written against `ctx.db.prepare(...)` therefore works on SQLite and throws on MySQL/Postgres.

**Fix:** use the engine-agnostic raw-SQL escape hatch (since v1.2.7):

```javascript
// SQLite and MySQL: ?
const rows = await ctx.query('SELECT * FROM User WHERE id = ?', [id]);
await ctx.execute('UPDATE User SET name = ? WHERE id = ?', ['Alice', id]);

// PostgreSQL: $1, $2
const rows = await ctx.query('SELECT * FROM "User" WHERE id = $1', [id]);
await ctx.execute('UPDATE "User" SET name = $1 WHERE id = $2', ['Alice', id]);
```

Better still, prefer the ORM (`ctx.User.where(u => u.id == $$, id).single()`), which is portable by construction. On a non-SQLite engine, `ctx.db.prepare()` now throws a descriptive error pointing you to `ctx.query()`.

## `ERR_INVALID_MODULE_SPECIFIER` on Linux after generating migrations on Windows

A migration snapshot generated on Windows before **1.3.1** stored `contextLocation`
with backslashes (e.g. `"..\\..\\AppContext.js"`). On Linux a backslash is a literal
filename character, so the CLI's `path.resolve()` built a bogus module specifier and
the ESM import of the context failed **before any migration ran** — a deploy could
crash-loop at boot even with a fully up-to-date database.

**Fix:** upgrade to `masterrecord@1.3.1`. The snapshot writer now stores POSIX
separators, and every CLI read site normalizes on load — so already-committed
backslash snapshots keep working without regeneration.

## "Bulk insert failed, falling back to individual inserts" in the logs

Before **1.3.1**, saving a batch whose rows populated *different* column sets (some
rows leave optional fields unset, and auto-PKs are always skipped) emitted one
multi-row INSERT built from the FIRST row's column list — malformed for the rest
(MySQL `ER_WRONG_VALUE_COUNT_ON_ROW`) — and the context silently fell back to slow
per-row inserts. Rows whose column COUNT matched but column SET differed could even
land values in the wrong columns.

**Fix:** upgrade to `masterrecord@1.3.1`. Heterogeneous batches are sub-grouped by
column signature, one multi-value INSERT per signature, omitted columns keep their
database `DEFAULT`, and ids map back to entities in their original input order.

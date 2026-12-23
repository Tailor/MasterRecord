# MasterRecord Methods Reference

## Common Confusion: Dbset Methods vs Lambda Functions

MasterRecord has two types of methods that are often confused:

### 1. Dbset Methods (Called on context.EntityName)

These are methods you call **directly on the dbset**:

```javascript
const user = context.User.new();              // ✅ Dbset method
context.User.add(user);                        // ✅ Dbset method
context.User.where(u => u.id == $, 1);        // ✅ Dbset method
context.User.toList();                         // ✅ Dbset method
context.User.single();                         // ✅ Dbset method
context.User.remove(user);                     // ✅ Dbset method
```

**Location**: `QueryLanguage/queryMethods.js`

### 2. Lambda Expression Functions (Used inside WHERE/AND clauses)

These are **functions used INSIDE the lambda expression string**:

```javascript
// ✅ .any() - Used inside lambda
context.User.where(u => u.id.any($$), "1,2,3").toList();

// ✅ .like() - Used inside lambda
context.User.where(u => u.name.like($$), "John%").toList();

// ✅ .includes() - Used inside lambda (transforms to .any())
context.User.where(u => $$.includes(u.id), [1, 2, 3]).toList();
```

**Location**: `QueryLanguage/queryScript.js` (parsed from lambda string)

---

## Complete Method List

### Dbset Methods

| Method | Description | Example |
|--------|-------------|---------|
| `.new()` | Create new entity instance | `const user = context.User.new();` |
| `.add(entity)` | Track entity for INSERT | `context.User.add(user);` |
| `.remove(entity)` | Track entity for DELETE | `context.User.remove(user);` |
| `.where(lambda, ...args)` | Filter query | `context.User.where(u => u.id == $, 1)` |
| `.and(lambda, ...args)` | Add AND condition | `.where(...).and(u => u.active == true)` |
| `.orderBy(lambda)` | Sort ascending | `.orderBy(u => u.name)` |
| `.orderByDescending(lambda)` | Sort descending | `.orderByDescending(u => u.created_at)` |
| `.take(n)` | Limit results | `.take(10)` |
| `.skip(n)` | Offset results | `.skip(20)` |
| `.search({ in, query })` | Full-text search (see [FULL_TEXT_SEARCH.md](FULL_TEXT_SEARCH.md)) | `context.MemoryDoc.search({ in: ['title','body'], query: 'auth login' })` |
| `.toList()` | Execute and return **all** matching rows as an array (no implicit limit — use `.take(n)`/`.skip(n)` to page) | `.where(...).toList()` |
| `.single()` | Execute and return one | `.where(...).single()` |
| `.first()` | Execute and return first | `.where(...).first()` |
| `.asSplitQuery().include(lambda)` | Eager load relationships (a plain `include()` throws on SQLite and MySQL, up to 1.54.0) | `.asSplitQuery().include(u => u.Posts)` |
| `.raw(sql)` | Execute raw SQL | `.raw("SELECT * FROM User")` |

### Query & context methods added in 1.6–1.12 (Entity Framework parity)

| Method | EF Core equivalent | Description |
|--------|-------------------|-------------|
| `.find(pk)` / `.find(a, b)` / `.find({ a, b })` | `Find` | Identity-map first (no query if tracked), then database; composite keys (two+ `.primary()` columns = EF `HasKey(a, b)`) |
| `.include('p => p.tags').thenInclude('t => t.category')` | `Include().ThenInclude()` | Nested eager loading; split query (one batched query per level) |
| `.asSplitQuery()` (before `include()`) | `AsSplitQuery` | Each include loads as a separate batched query |
| `.any([lambda, ...args])` | `Any` | Does at least one row match? |
| `.sum(field)` / `.avg(field)` / `.min(field)` / `.max(field)` | `Sum/Average/Min/Max` | Aggregates over the filtered query (`sum` of nothing → 0, others → null) |
| `.thenBy(field)` / `.thenByDescending(field)` | `ThenBy` | Secondary sort keys after `orderBy` |
| `.distinct()` | `Distinct` | `SELECT DISTINCT` |
| `.groupBy('o => o.status').aggregate({ n: 'count', total: ['sum','amount'] }, { having, orderBy })` | `GroupBy` + `Select(g => new {…})` | `GROUP BY` / `HAVING` SQL; returns plain rows |
| `.where('c => c.board_id.any($$)', ctx.Board.where(...).select('b => b.id'))` | `Where(c => ids.Contains(c.BoardId))` over a query | `IN (SELECT …)` subquery; the subquery selects one column, same database (1.33.0) |
| `.where('c => !c.status.any($$)', list or query)` | `!list.Contains(x)` | `NOT IN (…)` (1.33.0). Note SQL: NOT IN with a NULL in the list matches nothing |
| `.pick('c => c.id', { name: 'c => c.title', preview: 'c => c.story.slice(0, 300)', size: 'c => c.story.length' })` | `Select(c => new { … })` | Plain, untracked rows of the named columns. Of a text column: `.slice(start, end)` and `.length`, worked out by the database. Ends in `.toList/.single/.first` (1.47.0) |
| `ctx.bulkUpdate('Card', [{ id: 1, position: 2 }, …])` | `UpdateRange` + `SaveChanges` | Each row its own values, one UPDATE per 500 rows, one transaction; a missing row throws (1.47.0) |
| `.join(ctx.Board, 'c => c.board_id', 'b => b.id')` / `.leftJoin(...)` | `Join` / `GroupJoin…DefaultIfEmpty` | INNER / LEFT JOIN; then `.where/.and` (any table, WHERE), `.pick('c => c.title', { room: 'r => r.name' })`, `.orderBy/.thenBy[Descending]`, `.take/.skip`, `.toList/.single/.count`. A joined query's own `where()` goes in its ON clause. Plain rows, typed numbers and booleans (1.33.0) |
| `.upsert(rows, { on: [...], update })` | `ExecuteUpsert` / `ON CONFLICT` | Insert or update by a unique key; `update` takes fields, `{ col: 'increment'\|'max'\|'min'\|'ifNull'\|'set' }`, `{ col: { set: v } }` or `false`. Values are written as given, like `executeUpdate()`: field transformers run, `db.set()` does not (1.34.0) |
| `await ctx.T.insert(row)` / `.insert([rows])` | `ExecuteInsert` (no EF equivalent; Dapper-style insert) | One row written now, untracked: never added to the change tracker, no `saveChanges()`, other pending changes stay pending. Same preparation as `add()` (validators, `.set()`, hooks, defaults, timestamps, coercion). Returns the stored row read back by its key, including the new id and foreign-key columns, as a plain object; an array inserts in order, all or nothing. Unknown keys refused. Joins `ctx.transaction()` under a savepoint; driver errors thrown as-is (1.40.0) |
| `.executeUpdate({ n: { increment: 1 }, peak: { max: v } })` | `SetProperty(x => x.N, x => x.N + 1)` | Update operations, parameterized: increment, decrement, max, min, ifNull (1.34.0) |
| `.forUpdate({ skipLocked, noWait })` | `FOR UPDATE` hint | Row locks until the transaction ends (PostgreSQL, MySQL 8); accepted, no effect on SQLite (1.34.0) |
| `.countDistinct('col')` or `.countDistinct(x => x.col)` (lambda: 1.44.0, also `sum`, `avg`, `min`, `max`, `sumLength`), `aggregate({ n: ['countDistinct', 'x => x.col'] })` | `Select(x => x.Col).Distinct().Count()` | `COUNT(DISTINCT col)` (1.34.0) |
| `.sumLength('body')` | `Sum(x => x.Body.Length)` | Total characters of a text column: `SUM(LENGTH(col))` on SQLite, `SUM(CHAR_LENGTH(col))` on PostgreSQL and MySQL; NULL counts as nothing; 0 for no rows (1.39.0) |
| `.where('n => n.title.ilike($$)', `%${escapeLike(q)}%`)` | `EF.Functions.ILike` | Case-insensitive LIKE on every engine; `!x.like($$)` / `!x.ilike($$)` = NOT LIKE; backslash escapes everywhere (1.35.0) |
| `aggregate({ tokens: ['sum', 'r => r.value', { when: { metric: 'tokens' } }] })` | `g.Sum(x => x.Metric == "tokens" ? x.Value : 0)` | Conditional aggregate: `SUM(CASE WHEN … THEN col END)`; `when` takes values, lists or null (1.35.0) |
| `.forUpdate({ noKey: true })` | — | PostgreSQL `FOR NO KEY UPDATE` (1.35.0) |
| `.where('r => r.used < r.limit')` | `Where(r => r.Used < r.Limit)` | Compare two columns of the same row (1.36.0) |
| `.where('r => r.used + r.held + $$ <= r.limit', n)` | `Where(r => r.Used + r.Held + n <= r.Limit)` | Arithmetic (`+ - *`) over the row's columns, `$$` and numbers; `$$ > r.x` too (1.37.0) |
| `ctx.database.listTables()` / `tableExists(t)` / `getColumns(t)` / `listIndexes(t?)` | `DatabaseModel` (scaffolding) | Schema inspection on every engine (1.36.0); `listIndexes` gives `columns` in order (1.38.0) |
| `ctx.database.findNarrowFloatColumns()` / `widenFloatColumns()` | — | Find and repair 4-byte float columns made before 1.36 (1.36.0) |
| `await this.dropNotNull({ tableName, name })` (migration schema; `name` may be a list) | `AlterColumn(nullable: true)` | Make columns optional in place: only NOT NULL goes; type, default, data, other columns, indexes, triggers and child rows stay; works on columns no model declares; already nullable or missing = skipped. Returns `{ tableName, changed, skipped, method }` (1.41.0) |
| `new (class extends masterrecord.schema {})(Ctx)` + `init({})` | — | A schema used from a script or test: `dropColumn`, `alterColumn`, `dropNotNull`, `createIndex`, `renameColumn`, … work without the migration runner, or throw; none logs and does nothing (1.41.0) |
| `await this.createGuard({ tableName, name, on, refuseWhen, message })` / `dropGuard({ tableName, name })` (schema) | `HasTrigger` (declared, not written by EF) | Refuse inserts/updates declaratively: `refuseWhen` is `true`, `{ column, equals \| notEquals \| isNull }`, `{ exists \| notExists: { tableName, match } }`, `all`/`any`/`not`; compiled to triggers on SQLite, MySQL and PostgreSQL; the refused write throws with `message`; no SQL text accepted (1.42.0) |
| `ctx.transaction(fn, { isolation, lock })` / `beginTransaction({ isolation, lock })` | `BeginTransaction(IsolationLevel)` | `isolation`: `'read committed' \| 'repeatable read' \| 'serializable'` (PostgreSQL `BEGIN ISOLATION LEVEL`, MySQL `SET TRANSACTION ISOLATION LEVEL` for that transaction; SQLite accepts it, always serializable). `lock`: `'deferred' \| 'immediate' \| 'exclusive'` = SQLite `BEGIN IMMEDIATE` etc., refused on PostgreSQL/MySQL. Unknown keys and values throw (1.42.0) |
| `.byteSlice('bytes', { start, length })` | `Select(x => new { x.Bytes.Length, Head = x.Bytes.Take(n) })` | Size in bytes and a slice of a `binary()` column for the first matching row, without reading the whole value: `{ size, bytes }` (Buffer) or `null` for no row (1.42.0) |
| `binary()` values: `Buffer` / `Uint8Array` in `insert()`, `add()`, `where('x => x.bytes == $$', buf)` | `byte[]` | Written as bytes on every engine (before: refused, or written as NULL), compared in `where` (compare-and-set with `executeUpdate`), read back as `Buffer` (1.42.0) |
| `context.closeDatabase(file)` | — | Close a SQLite file's pooled connection now (refused while a context is open on it). A pooled connection is never reused once its path names another file or none, so delete-and-recreate works without it (1.42.0) |
| `ctx.database.advisoryLock(name)` | — | Named lock until the transaction ends: PostgreSQL xact lock, MySQL GET_LOCK, no-op on SQLite (1.36.0) |
| `ctx.database.lockTable(tables, { mode })` | `LOCK TABLE` (raw SQL in EF) | Inside a transaction: PostgreSQL `LOCK TABLE … IN <MODE> MODE` (`'access share'` … `'access exclusive'`, the default); SQLite takes the database write lock now; MySQL throws (LOCK TABLES commits the transaction) (1.43.0) |
| `ctx.connectionInTransaction` | `Database.CurrentTransaction != null` | True when a statement of this context, sent now, would run in an open transaction: its own, or one this code was called from inside (1.49.0: not another request's); `ctx.inTransaction` is this context's own (1.43.0) |
| `ctx.inTransaction` | `Database.CurrentTransaction != null` | True when this context has a transaction open and the code that asks is in it; false for another caller of a shared context (1.54.0) |
| `a.transaction(async () => { await b.X.insert(…) })` | `b.Database.UseTransaction(tx)` | Another context on the same connection joins the transaction by itself; its own `transaction()` there is a savepoint (1.45.0) |
| `await ctx.database.explain(() => reads)` | `ToQueryString` + `EXPLAIN` | How the database runs each read the function sends: `[{ sql, params, plan }]`, the plan in the engine's own words; takes no SQL text (1.48.0) |
| `await ctx.database.analyze('Card')` | — | `ANALYZE`: refresh the planner's statistics after loading many rows (1.48.0) |
| `await ctx.database.pragma(name, value?)` | connection string keywords | Read or set a SQLite pragma on this connection; throws on other engines (1.48.0) |
| `await ctx.database.now()` | `DateTime.UtcNow` inside a query | The database server's clock in milliseconds (1.45.0) |
| `ctx.injectFault({ op, table, column, when, error, times })` / `ctx.clearFaults()` | `IDbCommandInterceptor` throwing | Tests: fail the next matching statement `before` it runs or `after` it ran, without touching internals; returns `{ hits, remaining, remove() }` (1.43.0) |
| `ctx.database.listRelations()` / `listViews()` / `relationKind(name)` | `DatabaseModel` | Tables and views with their kind (`table`, `view`, `materialized view`, `foreign table`); `tableExists` is base tables only (1.43.0) |
| `ctx.database.listRoutines()` / `listTypes()` | `DatabaseModel` | Stored functions/procedures; PostgreSQL enums, domains and ranges; extension members left out (1.43.0) |
| `listIndexes()` → `keys`, `partial`, `predicate`, `valid`, `ready`, `origin`; `getColumns()` → `primaryKey`, `default`, `rawDefault`, `maxLength` | `DatabaseModel` | Index key order/collation/prefix, partial predicate (read-only text), PostgreSQL validity, UNIQUE-constraint origin; SQLite lists an inline UNIQUE (1.43.0) |
| `createIndex({ …, where: { column, isNull: false } })` / `createCompositeIndex({ …, where })` | `HasFilter` | Partial index from a condition (guard language without `exists`), compiled on SQLite/PostgreSQL; MySQL throws (1.43.0) |
| `createGuard({ on: ['delete'], … })` | — | Refuse deletes by a condition over the old row (1.43.0) |
| `schema.rebuildFullTextIndex({ tableName, columns })` | — | Index the rows a table already held: FTS5 `rebuild`, tsvector recompute on PostgreSQL, no-op on MySQL (1.43.0) |
| `db.string(n)` | `HasMaxLength(n)` | VARCHAR(n) on PostgreSQL/MySQL; TEXT on SQLite (1.43.0) |
| `.toObjectList([options])` | projection | Plain-object results (not tracked): the model's declared columns, as `entity.toObject()` gives them; mapped straight from the driver rows, no entity built (1.41.0) |
| `.asNoTracking().select('r => [r.id, r.name]').toList()` | `AsNoTracking().Select(...)` | A projection under no tracking returns plain rows (the selected columns, same values and coercion as before), no entity built: 20,000 ids in ~1 ms instead of ~50 ms (1.41.0) |
| `.pluck(field)` | — | One column, as a SQL projection |
| `.asNoTracking()` / `.asTracking()` | `AsNoTracking/AsTracking` | Per-query tracking control |
| `.ignoreQueryFilters([names])` | `IgnoreQueryFilters` | Skip global query filters |
| `.executeUpdate({...})` / `.executeDelete()` | `ExecuteUpdate/ExecuteDelete` | Set-based writes, no tracker |
| `.cache()`, `.last()`, `.exists()`, `.findById()`, `.count()`, `.removeRange()`, `.track()` | — | (existing, previously undocumented here) |
| `context.add(e)` / `remove(e)` / `addRange` / `removeRange` | `Add/Remove` | Context-level add/remove |
| `context.entry(e)` / `entries([model])` / `hasChanges()` | `Entry/Entries/HasChanges` | Change-tracker introspection |
| `await context.entry(e).load('nav')` / `context.loadNavigation(e, 'nav')` / `entry(e).isLoaded('nav')` | `Reference(n).Load()` / `Collection(n).Load()` | Explicit loading of belongsTo / hasOne / hasMany / hasManyThrough (any engine) |
| `await entity.nav` (lazy, default) / `.lazyLoadingOff()` → `null` until loaded | lazy loading | Unloaded navigation returns a Promise that loads once and caches; loaded reads are synchronous |
| `context.transaction(fn[, options])` / `beginTransaction([options])/commit/rollback` / savepoints | `Database.BeginTransaction` | Explicit transactions; options `{ isolation, lock }` since 1.42.0 |
| `context.queryFilter(model, name, lambda, ...args)` | `HasQueryFilter` | Global (named) query filters |
| `context.on(event, fn)` | `SavingChanges`/interceptors | `savingChanges`, `savedChanges`, `saveChangesFailed`, `tracked`, `stateChanged`, `command`, `retry` |
| `context.setRetryOnFailure(opts)` | `EnableRetryOnFailure` | Transient-error retry |
| `await context.healthCheck()` / `await context.canConnect()` | `Database.CanConnect` / health check | `{ healthy, engine, latencyMs, version, … }`; never throws |
| `context.setQueryTrackingBehavior('no-track')` / `clearChangeTracker()` / `reset()` / `close()` | `QueryTrackingBehavior` / `ChangeTracker.Clear` / `Dispose` | Tracker lifetime |
| `context.setTrackedEntityWarningThreshold(n)` | — | One-time warning when the tracked set reaches `n` (default 10,000; `0` = off; or `MASTERRECORD_TRACKED_WARN_THRESHOLD`) |
| `db.rowVersion()` / `db.concurrencyToken()` (model builder) | `IsRowVersion` / `IsConcurrencyToken` | Optimistic concurrency (throws `ConcurrencyError`) |
| `db.belongsTo(...).onDelete('cascade'\|'restrict'\|'setNull'\|'noAction')` / `.excludeForeignKeyFromMigrations()` | `OnDelete` / EF 11 | FK constraint behavior |
| `db.defaultSql('CURRENT_TIMESTAMP')` | `HasDefaultValueSql` | Database-side default expression (read back after insert) |
| `db.computed('expr', { stored: true })` | `HasComputedColumnSql` | `GENERATED ALWAYS AS (expr) STORED\|VIRTUAL`; never written, read back after insert |
| `db.check('qty >= 0', 'CK_name')` | `HasCheckConstraint` | Column CHECK constraint |
| `db.owned(Address)` / `db.owned()` | `OwnsOne().ToJson()` / `ComplexProperty` | JSON column, hydrated class on read, nested mutations detected at save |
| `db.manyToMany('Tag', { through?, foreignKey?, otherKey? })` | `HasMany().WithMany()` (skip navigation) | Implicit join entity (`PostTag`) synthesized by the context |
| `ctx.dbset(Cat, { extends: Animal, discriminator?, value? })` | TPH (`HasDiscriminator().HasValue()`) | One table + discriminator; `ctx.Cat` filtered by type; `ctx.Animal` materializes derived types |
| `(await post.tags).add(tag)` / `.remove(tag)`; `entry(e).collection(nav).add/remove/load`; `entry(e).reference(nav).load` | `Collection(n).Add/Remove/Load`, `Reference(n).Load` | Tracked; persisted by `saveChanges()` |

Not yet supported: `groupBy()` over a join, joins on more than one column pair.

Conditions may nest to any depth: `a && (b || (c && !(d || e)))` (1.46.0). Precedence is JavaScript's: `!`, then `&&`, then `||`. As in SQL, a comparison with a `null` column is neither true nor false, so `!(u.age == $$)` leaves out rows whose `age` is null, like `u.age != $$`.

### Lambda Expression Functions

| Function | Used Inside | Description | Example |
|----------|-------------|-------------|---------|
| `.any($$)` | WHERE/AND | IN clause (comma-separated) | `u => u.id.any($$), "1,2,3"` |
| `.like($$)` | WHERE/AND | LIKE clause | `u => u.name.like($$), "John%"` |
| `.includes()` | WHERE/AND | IN clause (array) | `$$.includes(u.id), [1,2,3]` |

---

## Common Patterns

### Creating and Inserting Entities

```javascript
// Create new entity
const user = context.User.new();
user.name = "John Doe";
user.email = "john@example.com";
user.age = 30;

// Track for insert
context.User.add(user); // Optional - .new() auto-tracks

// Save to database
context.saveChanges();
```

### IN Clause Queries

```javascript
// Option 1: .any() with comma-separated string
context.User.where(u => u.id.any($$), "1,2,3").toList();

// Option 2: .includes() with array (Recommended)
const ids = [1, 2, 3];
context.User.where(u => $$.includes(u.id), ids).toList();

// Both produce: SELECT * FROM User WHERE id IN (?, ?, ?)
```

### LIKE Queries

```javascript
// Starts with
context.User.where(u => u.name.like($$), "John%").toList();

// Contains
context.User.where(u => u.email.like($$), "%@example.com%").toList();

// Produces: SELECT * FROM User WHERE name LIKE ?
```

### Complex Queries

```javascript
const activeUsers = context.User
    .where(u => $$.includes(u.role_id), [1, 2, 3])
    .and(u => u.active == true)
    .and(u => u.created_at > $, lastWeek)
    .orderByDescending(u => u.created_at)
    .take(50)
    .toList();
```

### Full-Text Search

```javascript
// Requires a migration with createFullTextIndex(); see docs/FULL_TEXT_SEARCH.md
const docs = await context.MemoryDoc
    .search({ in: ['title', 'body'], query: 'auth login' })
    .where(d => d.workspace_id == $$, workspaceId)
    .take(10)
    .toList();

// Each row has a __rank field (engine-specific scale)
docs.forEach(d => console.log(d.__rank, d.title));
```

---

## Why Your LLM Might Be Confused

### ❌ Common Misunderstanding

```javascript
// ❌ WRONG - Trying to call .any() on the dbset
context.User.any(...)  // Error: .any is not a function

// ✅ CORRECT - Use .any() inside the lambda expression
context.User.where(u => u.id.any($$), "1,2,3")
```

### Key Difference

- **Dbset methods**: Called on `context.EntityName` (e.g., `.new()`, `.add()`)
- **Lambda functions**: Used inside the `where()` lambda string (e.g., `.any()`, `.like()`)

---

## Implementation Details

### Dbset Methods
- **File**: `QueryLanguage/queryMethods.js`
- **Class**: `queryMethods`
- **Instance**: Created via `context.dbset(Model)`
- **Methods**: Prototype methods on `queryMethods` class

### Lambda Functions
- **File**: `QueryLanguage/queryScript.js`
- **Parsing**: `describeExpressionPartsFunctions()` (lines 304-388)
- **Whitelist**: `isFunction()` method (lines 505-513)
- **Recognized**: `any`, `like`, `include`

---

## Quick Reference

| What You Want | Correct Syntax |
|---------------|----------------|
| Create entity | `context.User.new()` |
| Add to context | `context.User.add(entity)` |
| Find by ID | `context.User.where(u => u.id == $, 1).single()` |
| Find multiple IDs | `context.User.where(u => $$.includes(u.id), [1,2,3]).toList()` |
| Search text | `context.User.where(u => u.name.like($$), "John%").toList()` |
| Complex filter | `context.User.where(u => u.active == true).and(u => u.age > $, 18).toList()` |

---

## Summary

✅ **`.new()` is a dbset method** - Added in latest version
✅ **`.any()` is a lambda function** - Already existed
✅ **`.includes()` is a lambda function** - Transforms to `.any()`
✅ **Both are different types of methods used in different places**

If your LLM says `.any()` doesn't exist, clarify that it's looking for a **dbset method** when it should be looking for a **lambda expression function**.

# MasterRecord Methods Reference

## Common Confusion: Dbset Methods vs Lambda Functions

MasterRecord has two types of methods that are often confused:

### 1. Dbset Methods (Called on context.EntityName)

These are methods you call **directly on the dbset**:

```javascript
const user = context.User.new();              // ✅ Dbset method
context.User.add(user);                        // ✅ Dbset method
context.User.where(u => u.id == $$, 1);       // ✅ Dbset method
await context.User.toList();                   // ✅ Dbset method
await context.User.single();                   // ✅ Dbset method
context.User.remove(user);                     // ✅ Dbset method
```

What reads or writes the database returns a Promise: `toList()`, `single()`, `count()`, `saveChanges()` and the like need `await`.

**Location**: `QueryLanguage/queryMethods.js`

### 2. Lambda Expression Functions (Used inside WHERE/AND clauses)

These are **functions used INSIDE the lambda expression string**:

```javascript
// ✅ .any() - Used inside lambda
await context.User.where(u => u.id.any($$), [1, 2, 3]).toList();

// ✅ .like() - Used inside lambda
await context.User.where(u => u.name.like($$), "John%").toList();

// ✅ .includes() - Used inside lambda (transforms to .any())
await context.User.where(u => $$.includes(u.id), [1, 2, 3]).toList();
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
| `.where(lambda, ...args)` | Filter query. A second `where()` adds its condition with AND | `context.User.where(u => u.id == $$, 1)` |
| `.and(lambda, ...args)` | Add AND condition | `.where(...).and(u => u.active == $$, true)` |
| `.orderBy(lambda)` | Sort ascending. It takes a lambda or the name of one column, `'name'` (1.55.0). A second `orderBy()` replaces the first (1.56.0); use `.thenBy()` to add a column. `{ nulls: 'first' }` or `{ nulls: 'last' }` after the column says where rows without a value go, in every sorting method; without it they come first on SQLite and MySQL and last on PostgreSQL (1.62.0). A value worked out from the row, or a condition, with its values: rows that it holds for count as 1 (1.62.0) | `.orderBy(u => u.name)`, `.orderBy(t => t.due_at, { nulls: 'last' })`, `.orderBy('t => t.due_at ?? t.created_at')`, `.orderByDescending('r => r.id == $$', id)` |
| `.orderByDescending(lambda)` | Sort descending | `.orderByDescending(u => u.created_at)` |
| `.take(n)` | Limit results; `take(0)` reads none (1.47.0) | `.take(10)` |
| `.skip(n)` | Offset results | `.skip(20)` |
| `.search({ in, query, prefix, config })` | Full-text search in the columns `in` names, all of the index or some (1.56.0; see [FULL_TEXT_SEARCH.md](FULL_TEXT_SEARCH.md#searching-some-of-the-columns)). `prefix: true` finds words by how they begin; `config` is the PostgreSQL text search configuration (1.52.0) | `context.MemoryDoc.search({ in: ['title','body'], query: 'auth login' })` |
| `.toList()` | Execute and return **all** matching rows as an array (no implicit limit — use `.take(n)`/`.skip(n)` to page) | `.where(...).toList()` |
| `.single()` | Execute and return one, or `null` | `.where(...).single()` |
| `.first()` / `.last()` | First or last row in the query's own order, or by primary key without one; `null` when nothing matches (1.48.0) | `.where(...).first()` |
| `.include(lambda)` | Load a relation together with the rows: `belongsTo`, `hasOne`, `hasMany`, `hasManyThrough`, `manyToMany`. One more query for each relation, not for each row (1.54.1) | `.include(u => u.Posts)` |
| `.raw(sql)` | Read this entity's rows with SQL of your own, sent as it is. With a query filter that has a value, call `ignoreQueryFilters()` first | `.raw("SELECT * FROM User")` |

### Using a query more than once

Asking a query does not change it (1.56.0). It keeps its conditions, so it can be asked again, and every clause gives a new query:

```javascript
const open = context.Card.where(c => c.done == $$, 0);

const total = await open.count();
const page = await open.orderBy(c => c.id).take(20).toList();
await open.executeUpdate({ done: 1 });      // every open card, not only the page
```

This holds for every way a query ends: `count`, `exists`, `any`, `first`, `last`, `single`, `find`, `toList`, `toObjectList`, `pluck`, the aggregates,
`executeUpdate` and `executeDelete`, for joins, and for a query used as a subquery. Each time, the database is asked again.

- A clause counts even when its result is thrown away: after `const q = context.Card.where(…); q.and(…);`, `q` has both conditions.
- Ask a query before you start the next one from the same variable. `const a = open.and(…); const b = open.and(…);` and then asking both throws "another query was started from the same variable before this one was asked": the two cannot be told from thrown-away clauses. Start each from the context, `context.Card.where(…)`, for example in a function.
- `executeUpdate()` and `executeDelete()` refuse a query with `take()`, `skip()`, `include()` or `groupBy()`: they would reach further than the query says.

### Query & context methods with their Entity Framework counterparts

The version in brackets is the one a method came in, from 1.33 on.

| Method | EF Core equivalent | Description |
|--------|-------------------|-------------|
| `.find(pk)` / `.find(a, b)` / `.find({ a, b })` | `Find` | Identity-map first (no query if tracked), then database; composite keys (two+ `.primary()` columns = EF `HasKey(a, b)`) |
| `.include('p => p.tags').thenInclude('t => t.category')` | `Include().ThenInclude()` | Load the next level too: one query per level. `include()` and `thenInclude()` take only the relation; a condition, a column list or parameters in them throw (1.54.1). The target's query filters hold |
| `.asSplitQuery()` | `AsSplitQuery` | Changes nothing: `include()` always works this way (1.54.1). It may stand anywhere |
| `.any([lambda, ...args])` | `Any` | Does at least one row match? |
| `.sum(field)` / `.avg(field)` / `.min(field)` / `.max(field)` | `Sum/Average/Min/Max` | Aggregates over the filtered query (`sum` of nothing → 0, others → null). Also of a value: `.sum('o => o.pieces * o.price')` (1.62.0) |
| `.whereExists(other, '(c, v) => v.card_id == c.id && v.n > $$', 1)` / `.whereNotExists(...)` | `Where(c => votes.Any(v => …))` | Rows that have, or have not, a row like it in `other`: a table, a query or a join. Also on a join, whose tables go by their names. The first name is the row of this query, the others are the tables of `other` (1.62.0) |
| `.orderByDescending('m => m.sent_at').takePer(1, 'm => m.chat_id')` | `GroupBy(m => m.ChatId).Select(g => g.OrderBy(…).First())` | The first rows of each group, in the order of the query; more than one column makes the group by all of them (1.62.0) |
| `.thenBy(field)` / `.thenByDescending(field)` | `ThenBy` | Secondary sort keys after `orderBy` |
| `.distinct()` | `Distinct` | `SELECT DISTINCT` |
| `.groupBy('o => o.status').aggregate({ n: 'count', total: ['sum','amount'] }, { having, orderBy })` | `GroupBy` + `Select(g => new {…})` | `GROUP BY` / `HAVING` SQL; returns plain rows. Without `groupBy()`, one object for all rows. What is added up can be a value: `['sum', 'o => o.pieces * o.price']` (1.62.0) |
| `.where('c => c.board_id.any($$)', ctx.Board.where(...).select('b => b.id'))` | `Where(c => ids.Contains(c.BoardId))` over a query | `IN (SELECT …)` subquery; the subquery selects one column, same database (1.33.0) |
| `.where('c => !c.status.any($$)', list or query)` | `!list.Contains(x)` | `NOT IN (…)` (1.33.0). Note SQL: NOT IN with a NULL in the list matches nothing |
| `.pick('c => c.id', { name: 'c => c.title', preview: 'c => c.story.slice(0, 300)', size: 'c => c.story.length' })` | `Select(c => new { … })` | Plain, untracked rows of the named columns. Of a text column: `.slice(start, end)` and `.length`, worked out by the database. Ends in `.toList/.single/.first` (1.47.0). `'c => c'` is every column, and a named one can be a value or a condition: `.pick('c => c', { at: 'c => c.due_at ?? c.created_at', mine: ['c => c.owner_id == $$', me] })` (1.62.0) |
| `ctx.bulkUpdate('Card', [{ id: 1, position: 2 }, …])` | `UpdateRange` + `SaveChanges` | Each row its own values, one UPDATE per 500 rows, one transaction; a missing row throws, or is left out with a third argument `{ missing: 'skip' }`. Every row needs its `id` (1.47.0) |
| `.join(ctx.Board, 'c => c.board_id', 'b => b.id')` / `.leftJoin(...)` | `Join` / `GroupJoin…DefaultIfEmpty` | INNER / LEFT JOIN, on a column of each, or on a condition: `.join(ctx.Board, '(c, b) => c.board_id == b.id && c.room_id == b.room_id')` (1.62.0). Then `.where/.and` (any table, or several with `'(c, b) => …'`, WHERE), `.groupBy/.aggregate`, `.sum` and its siblings, `.distinct`, `.exists`, `.forUpdate` (1.62.0), `.pick('c => c.title', { room: 'r => r.name' })`, `.orderBy/.thenBy[Descending]`, `.take/.skip`, `.toList/.single/.count`. A joined query's own `where()` goes in its ON clause. `orderBy`, `take`, `skip`, `select`, `distinct`, `pick` and `include` before `join()` throw. Plain rows, typed numbers and booleans (1.33.0). See [Names of a foreign key](#names-of-a-foreign-key) |
| `.upsert(rows, { on: [...], update })` | `ExecuteUpsert` / `ON CONFLICT` | Insert or update by a unique key; `update` takes fields, `{ col: 'increment'\|'max'\|'min'\|'ifNull'\|'set' }`, `{ col: { set: v } }` or `false`. Values are written as given, like `executeUpdate()`: field transformers run, `db.set()` does not (1.34.0). `returning: true`, or picks, gives the rows that were written; with `update: false` not those that were there, so of two who ask for the same one, one gets it (1.62.0) |
| `await ctx.T.insert(row)` / `.insert([rows])` | `ExecuteInsert` (no EF equivalent; Dapper-style insert) | One row written now, untracked: never added to the change tracker, no `saveChanges()`, other pending changes stay pending. Same preparation as `add()` (validators, `.set()`, hooks, defaults, timestamps, coercion). Returns the stored row read back by its key, including the new id and foreign-key columns, as a plain object; an array inserts in order, all or nothing. Unknown keys refused. Joins `ctx.transaction()` under a savepoint; driver errors thrown as-is (1.40.0) |
| `.executeUpdate({ n: { increment: 1 }, peak: { max: v } })` | `SetProperty(x => x.N, x => x.N + 1)` | Update operations, parameterized: increment, decrement, max, min, ifNull (1.34.0), multiply, and `floor` and `ceiling` for the three that reckon: `{ decrement: 5, floor: 0 }`. `{ from: 'o => o.pieces * o.price' }` takes a value from the row, `{ when: 'j => j.tries >= 3', then: 'failed', else: 'ready' }` chooses one; without `else` the others keep theirs. A value for the lambda goes behind it in a list: `['j => j.tries >= $$', 3]` (1.62.0) |
| `.executeUpdate({...}, { returning: true })` / `.executeDelete({ returning: ['c => c.id'] })` | — | Gives the rows that were written instead of their number: every column, or those named as in `pick()`. MySQL has no RETURNING: there the rows are locked, written by their keys and read again in one transaction (1.62.0) |
| `.forUpdate({ skipLocked, noWait })` | `FOR UPDATE` hint | Row locks until the transaction ends (PostgreSQL, MySQL 8, 1.34.0). SQLite takes its write lock for the transaction (1.62.0) |
| `.countDistinct('col')` or `.countDistinct(x => x.col)` (lambda: 1.44.0, also `sum`, `avg`, `min`, `max`, `sumLength`), `aggregate({ n: ['countDistinct', 'x => x.col'] })` | `Select(x => x.Col).Distinct().Count()` | `COUNT(DISTINCT col)` (1.34.0) |
| `.sumLength('body')` | `Sum(x => x.Body.Length)` | Total characters of a text column: `SUM(LENGTH(col))` on SQLite, `SUM(CHAR_LENGTH(col))` on PostgreSQL and MySQL; NULL counts as nothing; 0 for no rows (1.39.0) |
| `.where('n => n.title.ilike($$)', `%${escapeLike(q)}%`)` | `EF.Functions.ILike` | Case-insensitive LIKE on every engine; `!x.like($$)` / `!x.ilike($$)` = NOT LIKE; backslash escapes everywhere (1.35.0) |
| `aggregate({ tokens: ['sum', 'r => r.value', { when: { metric: 'tokens' } }] })` | `g.Sum(x => x.Metric == "tokens" ? x.Value : 0)` | Conditional aggregate: `SUM(CASE WHEN … THEN col END)`; `when` takes values, lists or null (1.35.0), and `{ equals, notEquals, greaterThan, atLeast, lessThan, atMost, isNull }`, more than one for a range, or it is a condition: `{ when: ['r => r.due_at < $$ && r.done == false', now] }` (1.62.0) |
| `.forUpdate({ noKey: true })` | — | PostgreSQL `FOR NO KEY UPDATE` (1.35.0) |
| `.where('r => r.used < r.limit')` | `Where(r => r.Used < r.Limit)` | Compare two columns of the same row (1.36.0) |
| `.where('r => r.used + r.held + $$ <= r.limit', n)` | `Where(r => r.Used + r.Held + n <= r.Limit)` | Arithmetic (`+ - *`) over the row's columns, `$$` and numbers; `$$ > r.x` too (1.37.0), with brackets (1.62.0) |
| `.where('r => (r.nickname ?? r.name) == $$', x)` / `.where('r => r.title.length > $$', 80)` | `Where(r => (r.Nickname ?? r.Name) == x)` | The first one that has a value; the number of characters of a text (1.62.0). `.where('u => u.email.toLowerCase() == $$', mail)` too: PostgreSQL answers it from an index over `{ column: 'email', lower: true }` (1.62.0) |
| `ctx.database.listTables()` / `tableExists(t)` / `getColumns(t)` / `listIndexes(t?)` | `DatabaseModel` (scaffolding) | Schema inspection on every engine (1.36.0); `listIndexes` gives `columns` in order (1.38.0) |
| `ctx.database.findNarrowFloatColumns()` / `widenFloatColumns()` | — | Find and repair 4-byte float columns made before 1.36 (1.36.0) |
| `await this.dropNotNull({ tableName, name })` (migration schema; `name` may be a list) | `AlterColumn(nullable: true)` | Make columns optional in place: only NOT NULL goes; type, default, data, other columns, indexes, triggers and child rows stay; works on columns no model declares; already nullable or missing = skipped. Returns `{ tableName, changed, skipped, method }` (1.41.0) |
| `new (class extends masterrecord.schema {})(Ctx)` + `init({})` | — | A schema used from a script or test: `dropColumn`, `alterColumn`, `dropNotNull`, `createIndex`, `renameColumn`, … work without the migration runner, or throw; none logs and does nothing (1.41.0) |
| `await this.createGuard({ tableName, name, on, refuseWhen, message })` / `dropGuard({ tableName, name })` (schema) | `HasTrigger` (declared, not written by EF) | Refuse inserts/updates declaratively: `refuseWhen` is `true`, `{ column, equals \| notEquals \| greaterThan \| atLeast \| lessThan \| atMost \| in \| notIn \| isNull }`, `{ exists \| notExists: { tableName, match } }`, `all`/`any`/`not`; compiled to triggers on SQLite, MySQL and PostgreSQL; the refused write throws with `message`; no SQL text accepted (1.42.0). `on` is a list of `'insert'`, `'update'`, `'delete'`; without it, all three |
| `ctx.transaction(fn, { isolation, readOnly, lock })` / `beginTransaction({ isolation, readOnly, lock })` | `BeginTransaction(IsolationLevel)` | `isolation`: `'read committed' \| 'repeatable read' \| 'serializable'` (PostgreSQL `BEGIN ISOLATION LEVEL`, MySQL `SET TRANSACTION ISOLATION LEVEL` for that transaction; SQLite accepts it, always serializable). `readOnly: true`: the database refuses a write in it (1.62.0). `lock: 'write'`: for one that reads and then writes; SQLite takes its write lock at the begin, the others lock the rows that you read with `forUpdate()` (1.62.0). `lock`: `'deferred' \| 'immediate' \| 'exclusive'` = SQLite `BEGIN IMMEDIATE` etc., refused on PostgreSQL/MySQL. Unknown keys and values throw (1.42.0) |
| `.byteSlice('bytes', { start, length })` | `Select(x => new { x.Bytes.Length, Head = x.Bytes.Take(n) })` | Size in bytes and a slice of a `binary()` column for the first matching row, without reading the whole value: `{ size, bytes }` (Buffer) or `null` for no row (1.42.0) |
| `binary()` values: `Buffer` / `Uint8Array` in `insert()`, `add()`, `where('x => x.bytes == $$', buf)` | `byte[]` | Written as bytes on every engine (before: refused, or written as NULL), compared in `where` (compare-and-set with `executeUpdate`), read back as `Buffer` (1.42.0) |
| `context.closeDatabase(file)` | — | Close a SQLite file's pooled connection now (refused while a context is open on it). A pooled connection is never reused once its path names another file or none, so delete-and-recreate works without it (1.42.0) |
| `ctx.database.advisoryLock(name, { wait })` | — | Named lock until the transaction ends: PostgreSQL xact lock, MySQL GET_LOCK, no-op on SQLite (1.36.0). Resolves to `true`; with `wait`, a number of milliseconds, to `false` when somebody else still has it then (1.62.0) |
| `await ctx.database.rows('old_users', { columns, where, orderBy, take })` | — | Rows of a table that no class describes, as the driver gives them. `where` is `{ column: value }`, a list or null (1.62.0) |
| `await ctx.database.databaseExists()` / `isSameAs(other)` | `RelationalDatabaseCreator.Exists` | Is there such a database? Do two contexts work on it with the same connections? (1.62.0) |
| `ctx.database.lockTable(tables, { mode })` | `LOCK TABLE` (raw SQL in EF) | Inside a transaction: PostgreSQL `LOCK TABLE … IN <MODE> MODE` (`'access share'` … `'access exclusive'`, the default); SQLite takes the database write lock now and waits for it up to the connection's `timeout` (1.59.1), but only before the transaction's first read: after one it fails with `SQLITE_BUSY` at once, and `transaction(fn, { lock: 'immediate' })` is what always waits; MySQL throws (LOCK TABLES commits the transaction) (1.43.0) |
| `ctx.connectionInTransaction` | `Database.CurrentTransaction != null` | True when a statement of this context, sent now, would run in an open transaction: its own, or one this code was called from inside (1.49.0: not another request's); `ctx.inTransaction` is this context's own (1.43.0) |
| `ctx.inTransaction` | `Database.CurrentTransaction != null` | True when this context has a transaction open and the code that asks is in it; false for another caller of a shared context (1.54.0) |
| `a.transaction(async () => { await b.X.insert(…) })` | `b.Database.UseTransaction(tx)` | Another context on the same connection joins the transaction by itself; its own `transaction()` there is a savepoint (1.45.0) |
| `await ctx.database.explain(() => reads)` | `ToQueryString` + `EXPLAIN` | How the database runs each read the function sends: `[{ sql, params, plan }]`, the plan in the engine's own words; takes no SQL text (1.48.0) |
| `await ctx.database.analyze('Card')` | — | `ANALYZE`: refresh the planner's statistics after loading many rows (1.48.0) |
| `await ctx.database.pragma(name, value?)` | connection string keywords | Read or set a SQLite pragma on this connection; throws on other engines (1.48.0) |
| `await ctx.database.size()` | `pg_database_size()` | Bytes the database takes on disk, on every engine (1.62.0) |
| `await ctx.database.backup(file)` | `SqliteConnection.BackupDatabase` | Copy the SQLite database into a new file while it is in use: one moment of it, with what is still in the `-wal` file and nothing of an open transaction. Never over a file that exists; throws on other engines (1.62.0) |
| `await ctx.database.now()` | `DateTime.UtcNow` inside a query | The database server's clock in milliseconds (1.45.0) |
| `ctx.injectFault({ op, table, column, when, error, times })` / `ctx.clearFaults()` | `IDbCommandInterceptor` throwing | Tests: fail the next matching statement `before` it runs or `after` it ran, without touching internals; returns `{ hits, remaining, remove() }` (1.43.0) |
| `ctx.database.listRelations()` / `listViews()` / `relationKind(name)` | `DatabaseModel` | Tables and views with their kind (`table`, `view`, `materialized view`, `foreign table`); `tableExists` is base tables only (1.43.0) |
| `ctx.database.listRoutines()` / `listTypes()` | `DatabaseModel` | Stored functions/procedures; PostgreSQL enums, domains and ranges; extension members left out (1.43.0) |
| `listIndexes()` → `keys`, `partial`, `predicate`, `valid`, `ready`, `origin`; `getColumns()` → `primaryKey`, `default`, `rawDefault`, `maxLength` | `DatabaseModel` | Index key order/collation/prefix, partial predicate (read-only text), PostgreSQL validity, UNIQUE-constraint origin; SQLite lists an inline UNIQUE (1.43.0) |
| `createIndex({ …, where: { column, isNull: false } })` / `createCompositeIndex({ …, where })` | `HasFilter` | Partial index from a condition (guard language without `exists`), compiled on SQLite/PostgreSQL; MySQL throws. A composite index's columns may be `{ column, order, collation }` (1.43.0), `{ column, ifNull: 0 }` and `{ column, lower: true }` (1.62.0) |
| `createGuard({ on: ['delete'], … })` | — | Refuse deletes by a condition over the old row (1.43.0) |
| `schema.rebuildFullTextIndex({ tableName, columns })` | — | Index the rows a table already held: FTS5 `rebuild`, tsvector recompute on PostgreSQL, no-op on MySQL (1.43.0). Brings a PostgreSQL index made before 1.56.0 up to date |
| `db.string(n)` | `HasMaxLength(n)` | VARCHAR(n) on PostgreSQL/MySQL; TEXT on SQLite (1.43.0) |
| `.toObjectList([options])` | projection | Plain-object results (not tracked): the model's declared columns, as `entity.toObject()` gives them; mapped straight from the driver rows, no entity built (1.41.0) |
| `.asNoTracking().select('r => [r.id, r.name]').toList()` | `AsNoTracking().Select(...)` | A projection under no tracking returns plain rows (the selected columns, same values and coercion as before), no entity built: 20,000 ids in ~1 ms instead of ~50 ms (1.41.0) |
| `.pluck(field)` | — | One column, as a SQL projection |
| `.asNoTracking()` / `.asTracking()` | `AsNoTracking/AsTracking` | Per-query tracking control |
| `.ignoreQueryFilters([names])` | `IgnoreQueryFilters` | Skip global query filters |
| `.executeUpdate({...})` / `.executeDelete()` | `ExecuteUpdate/ExecuteDelete` | Set-based writes, no tracker |
| `.findById(pk)` | — | Like `find()`, but always asks the database |
| `.count([lambda, ...args])` / `.exists()` | `Count` / `Any` | Number of rows; is there one? |
| `.cache()` | — | Keep the rows for the next same query, for 5 seconds. Counts and the other aggregates always ask the database, see [QUERY_CACHING_GUIDE.md](QUERY_CACHING_GUIDE.md) |
| `.removeRange(rows)` / `.track(row)` | `RemoveRange` / `Attach` | Mark rows for deletion; put a row under tracking |
| `context.add(e)` / `remove(e)` / `addRange` / `removeRange` | `Add/Remove` | Context-level add/remove |
| `context.entry(e)` / `entries([model])` / `hasChanges()` | `Entry/Entries/HasChanges` | Change-tracker introspection |
| `await context.entry(e).load('nav')` / `context.loadNavigation(e, 'nav')` / `entry(e).isLoaded('nav')` | `Reference(n).Load()` / `Collection(n).Load()` | Explicit loading of belongsTo / hasOne / hasMany / hasManyThrough (any engine) |
| `await entity.nav` (lazy, default) / `.lazyLoadingOff()` → `null` until loaded | lazy loading | Unloaded navigation returns a Promise that loads once and caches; loaded reads are synchronous |
| `context.transaction(fn[, options])` / `beginTransaction([options])/commit/rollback` / savepoints | `Database.BeginTransaction` | Explicit transactions; options `{ isolation, readOnly, lock }` |
| `context.queryFilter(model, name, lambda, ...args)` | `HasQueryFilter` | Global (named) query filters |
| `context.on(event, fn)` | `SavingChanges`/interceptors | `savingChanges`, `savedChanges`, `saveChangesFailed`, `tracked`, `stateChanged`, `command`, `retry`; `writing` is awaited before every write and can refuse it (1.62.0) |
| `context.setRetryOnFailure(opts)` | `EnableRetryOnFailure` | Transient-error retry |
| `await context.healthCheck()` / `await context.canConnect()` | `Database.CanConnect` / health check | `{ healthy, engine, latencyMs, version, … }`; never throws |
| `context.setQueryTrackingBehavior('no-track')` / `clearChangeTracker()` / `reset()` / `close()` | `QueryTrackingBehavior` / `ChangeTracker.Clear` / `Dispose` | Tracker lifetime |
| `context.setTrackedEntityWarningThreshold(n)` | — | One-time warning when the tracked set reaches `n` (default 10,000; `0` = off; or `MASTERRECORD_TRACKED_WARN_THRESHOLD`) |
| `db.rowVersion()` / `db.concurrencyToken()` (model builder) | `IsRowVersion` / `IsConcurrencyToken` | Optimistic concurrency (throws `ConcurrencyError`) |
| `db.belongsTo(...).onDelete('cascade'\|'restrict'\|'setNull'\|'noAction')` / `.excludeForeignKeyFromMigrations()` | `OnDelete` / EF 11 | FK constraint behavior |
| `db.defaultSql('CURRENT_TIMESTAMP')` | `HasDefaultValueSql` | Database-side default expression (read back after insert) |
| `db.computed('expr', { stored: true })` | `HasComputedColumnSql` | `GENERATED ALWAYS AS (expr) STORED\|VIRTUAL`; never written, read back after a save |
| `db.check('qty >= 0', 'CK_name')` | `HasCheckConstraint` | Column CHECK constraint |
| `db.owned(Address)` / `db.owned()` | `OwnsOne().ToJson()` / `ComplexProperty` | JSON column, hydrated class on read, nested mutations detected at save |
| `db.manyToMany('Tag', { through?, foreignKey?, otherKey? })` | `HasMany().WithMany()` (skip navigation) | Implicit join entity (`PostTag`) synthesized by the context. Deleting a post deletes its links, never the tags (1.59.0; before, the tags went too when they were loaded) |
| `ctx.dbset(Cat, { extends: Animal, discriminator?, value? })` | TPH (`HasDiscriminator().HasValue()`) | One table + discriminator; `ctx.Cat` filtered by type; `ctx.Animal` materializes derived types |
| `(await post.tags).add(tag)` / `.remove(tag)`; `entry(e).collection(nav).add/remove/load`; `entry(e).reference(nav).load` | `Collection(n).Add/Remove/Load`, `Reference(n).Load` | Tracked; persisted by `saveChanges()` |

#### Names of a foreign key

`Author(db) { db.belongsTo('Author', 'author_id'); }` gives the row two names: the relation `Author` and the column `author_id`.

| Where | Name |
|---|---|
| on a row, in `insert()`, `where()` and a subquery's `select()` | `p.author_id` |
| in `join()`, `pick()`, `groupBy()`, `countDistinct()` and `executeUpdate()` | `p.Author` (its value is the key) |

`orderBy()` and `pluck()` take neither. Give the relation the name of its column, `author_id(db) { db.belongsTo('Author', 'author_id'); }`, and
`author_id` works everywhere. Do not declare a second field for the column: `createTable` then makes it twice and fails.

### Rows

A row of a query, and a new row once it is saved, has these methods.

| Method | Description |
|--------|-------------|
| `await row.save()` | `saveChanges()` of its context: writes this row and every other pending change |
| `await row.delete()` | Mark it for deletion and save |
| `await row.reload()` | Read the columns again; unsaved changes are gone |
| `row.clone()` | A new row with the same columns, without the key; it is saved with the next save |
| `row.toObject({ includeRelationships, depth })` | A plain object with the columns and the relations, `depth` relations deep (1; `0` gives the columns only). Only the relations that are loaded, see [Entity serialization](../readme.md#toobjectoptions). A foreign key made by `belongsTo()` is not in it: read `row.author_id` |
| `row.toJSON()` | `toObject()` without relations, used by `JSON.stringify()` |

### More context methods

| Method | Description |
|--------|-------------|
| `ctx.env(folder)` / `ctx.env({ type, … })` | The connection: a folder with `env.<NODE_ENV>.json`, or the settings themselves. `type` is `'postgres'`, `'mysql'` or `'sqlite'`. In the constructor. `readonly: true` opens a SQLite file that is there without writing to it (1.62.0). `connection: ':memory:'` is a SQLite database in memory, one for each context, gone when it closes (1.62.0) |
| `ctx.useSqlite(folder)` / `await ctx.useMySql(folder)` | The older way to do the same with a folder |
| `ctx.dbset(Model, [tableName])` | Register an entity. Returns `.seed()` and `.queryFilter()` |
| `ctx.tablePrefix = 'app_'` | In front of every table name; set it before `dbset()` |
| `ctx.compositeIndex(Model, columns, { name, unique, where })` | An index over more than one column. Call it before the `dbset()` of the model, otherwise it has no effect. A column may be `{ column, order, collation, ifNull, lower }` |
| `ctx.seedConfig(options)` | Defaults of the seeds, see [Seed configuration](../readme.md#seed-configuration-api) |
| `ctx.query(sql, params)` / `ctx.execute(sql, params)` | SQL of your own. A SELECT returns an array of rows. Placeholders are the engine's: `?` on SQLite and MySQL, `$1` on PostgreSQL |
| `ctx.bulkCreate('Card', rows)` | New rows in one save, with hooks. Returns them with their keys |
| `ctx.bulkDelete('Card', ids)` | One DELETE, without hooks. Returns the number of rows |
| `ctx.attach(row, [changes])` / `ctx.attachAll(rows)` | Take a row of another context, or one read with `asNoTracking()`, and mark it as changed: the next `saveChanges()` writes it |
| `await ctx.update('Card', id, changes)` | Read a row and set the fields; `saveChanges()` writes them |
| `ctx.detach(row)` | Stop tracking a row and forget its changes |
| `ctx.linkNavigation(row, 'tags', tag)` / `await ctx.unlinkNavigation(row, 'tags', tag)` | What `entry(row).collection('tags').add()` and `.remove()` do |
| `ctx.isNavigationLoaded(row, 'Posts')` | Is the relation loaded? |
| `ctx.removeQueryFilter('Card', [name])` | Take a global query filter away |
| `ctx.once(event, fn)` / `ctx.off(event, fn)` | Listen one time; stop listening. `on()` also returns a function that stops |
| `await ctx.commitTransaction()` / `await ctx.rollbackTransaction()` | Other names of `commit()` and `rollback()` |
| `await ctx.createSavepoint(name)` / `rollbackToSavepoint(name)` / `releaseSavepoint(name)` | Undo a part of an open transaction. `rollbackToSavepoint()` also ends the savepoint |
| `ctx.getCacheStats()` / `clearQueryCache()` / `setQueryCacheEnabled(bool)` / `endRequest()` | The cache behind `.cache()`; `endRequest()` empties it |
| `` ctx.$$ `` | The placeholder for TypeScript and ESLint: `` u => u.id == ctx.$$ `` |
| `await context.closeAll()` / `context.getPoolStats()` | On the class: close every shared connection (at shutdown); which are open |

From the package: `import masterrecord from 'masterrecord'` has `context`, `schema`, `ContextPool`, `ConcurrencyError`, `escapeLike`, `sql`,
`configureLogging`, `getLoggingConfig`, `configureRetry` and `isTransientError`. [Change tracking](CHANGE_TRACKING_AND_CONTEXT_LIFETIME.md) shows the
pool, logging and retries.

### Tables and migrations (`ctx.database`)

| Method | Description |
|--------|-------------|
| `await ctx.database.ensureCreated()` / `ensureDeleted()` | Create the database and all tables when it has none; drop the database. One after the other on the same context gives an empty database (on SQLite since 1.58.0) |
| `await ctx.database.hasTables()` / `canConnect()` | Is there a table? Does the database answer? |
| `await ctx.database.generateCreateScript()` | The SQL that `ensureCreated()` would run, with the indexes (1.58.0; before, without them) |
| `await ctx.database.migrate([target], { migrationsPath })` | Apply what is pending, or go up or down to a migration; `'0'` undoes all |
| `getMigrations()` / `getPendingMigrations()` / `getAppliedMigrations()` / `getAppliedMigrationRows()` | Which migrations there are, wait, and ran (and when) |
| `generateMigrationScript({ from, to, idempotent })` | The SQL of migrations, without running them |
| `hasPendingModelChanges()` | Has the model changed since the last migration? |
| `baseline(id)` / `getBaselineScript(id)` | Record a migration as applied without running it |

The rest of `ctx.database` (reading the schema, locks, plans) is in the table above. The [migrations guide](MIGRATIONS_GUIDE.md) has
[the same from code](MIGRATIONS_GUIDE.md#from-code), the [command line](MIGRATIONS_GUIDE.md#migration-commands) and the
[schema methods](MIGRATIONS_GUIDE.md#schema-methods) of a migration.

### Columns and relations (model builder)

| Kind | Methods |
|------|---------|
| Types | `string([n])`, `text()`, `mediumtext()`, `longtext()`, `integer()`, `bigint()`, `float()`, `decimal([precision, scale])`, `boolean()`, `date()`, `time()`, `datetime()`, `timestamp()`, `json()`, `owned([Class])`, `uuid()`, `binary()`, `type(name, [size])` for others, such as `type('jsonb')`. What they are on each engine: [Field types](../readme.md#field-types) |
| Keys | `primary()`, `auto()`; two or more `primary()` columns make a composite key |
| NULL | `nullable()` (the default), `notNullable()`; `notNullable({ allowEmpty: true })` also accepts `''` in a text (1.44.0) |
| Values | `default(value)`, `defaultSql(sql)`, `computed(sql, { stored })`, `check(sql, [name])`, `rowVersion()`, `concurrencyToken()` |
| Reading and writing | `get(fn)`, `set(fn)`, `transform({ toDatabase, fromDatabase })`, `virtual()` (without effect: the field is a column like any other. A property the class does not declare is not stored) |
| Indexes | `unique()`, `index([name])`, and `static compositeIndexes = [...]` on the class |
| Checks | `required()`, `email()`, `minLength(n)`, `maxLength(n)`, `pattern(regex)`, `min(n)`, `max(n)`, `custom(fn)`, each with a message of your own |
| Relations | `belongsTo(entity, [foreignKey])`, `hasOne(entity, [foreignKey])`, `hasMany(entity, [foreignKey])`, `hasManyThrough(joinEntity, [foreignKey])`, `manyToMany(entity, options)`, then `lazyLoadingOff()`. On the `belongsTo()`, which makes the foreign key: `onDelete('cascade' \| 'restrict' \| 'setNull' \| 'noAction')`, `stopCascadeOnDelete()`, `excludeForeignKeyFromMigrations()`. `stopCascadeOnDelete()` can also stand on the `hasMany()` or `hasOne()` (1.58.0) |
| Hooks | `beforeSave()`, `afterSave()`, `beforeDelete()`, `afterDelete()` as methods of the class |

A `belongsTo()` and a `hasOne()` are required until you add `nullable()`.

### Environment settings

| Variable | Description |
|----------|-------------|
| `NODE_ENV`, or `master` | Picks `env.<name>.json` |
| `MASTERRECORD_CONNECTION_OVERRIDE` | The connection as JSON, instead of the file; what `--connection` sets |
| `LOG_SQL=true` | Log every statement. They have the level `debug`, which it turns on (1.55.0) |
| `MR_SENSITIVE_LOGGING=true` | Show values in the log; without it each is `?` |
| `MR_SLOW_QUERY_MS=250` | Warn about slower statements |
| `MR_SILENT_MIGRATIONS=true` | Do not log what a migration runs |
| `MR_POOL_IDLE_MS` | How long a connection without a context stays open (60000; `0` closes it at once) |
| `MR_SQLITE_FOREIGN_KEYS=off` | SQLite does not enforce foreign keys |
| `MASTERRECORD_TRACKED_WARN_THRESHOLD` | When to warn about many tracked rows (10000; `0` is off) |
| `MASTERRECORD_SILENCE_CROSS_CONTEXT=1` | No warning when a save leaves out a change of another context |
| `QUERY_CACHE_ENABLED`, `QUERY_CACHE_TTL`, `QUERY_CACHE_SIZE` | The cache behind `.cache()`, see [QUERY_CACHING_GUIDE.md](QUERY_CACHING_GUIDE.md) |

### Lambda Expression Functions

| Function | Used Inside | Description | Example |
|----------|-------------|-------------|---------|
| `.any($$)` | WHERE/AND | IN clause. The value is an array, a query that selects one column (1.33.0), or a string with commas. An empty list matches nothing | `u => u.id.any($$), [1, 2, 3]` |
| `$$.includes()` | WHERE/AND | The same, written the other way round | `u => $$.includes(u.id), [1, 2, 3]` |
| `.like($$)` | WHERE/AND | LIKE clause | `u => u.name.like($$), "John%"` |
| `.ilike($$)` | WHERE/AND | LIKE that ignores case, on every engine (1.35.0). Put `escapeLike(text)` around text of a user | `u => u.name.ilike($$), "john%"` |
| `!u.id.any($$)`, `!u.name.like($$)` | WHERE/AND | NOT IN, NOT LIKE | `u => !u.id.any($$), [1, 2]` |

Next to these a condition can hold: `==`, `!=`, `<`, `<=`, `>`, `>=` between a column and `$$`, a number, a text in quotes,
`null` or another column of the row; `+`, `-` and `*` over them (1.37.0); `a ?? b` in brackets, `.length` and `.toLowerCase()` of a text (1.62.0); `&&`, `||`, `!` and brackets. A column alone says that it has a value, and `!r.team` that it has none, also of a boolean:
write `r.done == true` or `r.done == false`. Anything else, such as
`u.email.trim()`, throws: a condition is read as text and never run as JavaScript. For the same reason a variable cannot stand in it: `u => u.name == name`
throws (1.55.0). Write `$$` and pass the variable. Numbers, quoted text, `true`, `false` and `null` can stand in it.
Quoted text is always that text: `r.name == 'null'` looks for the word, `r.name == null` for rows without a name (1.58.0). A value for `$$` can be a BigInt (1.58.0).

Conditions may nest to any depth: `a && (b || (c && !(d || e)))` (1.46.0). Precedence is JavaScript's: `!`, then `&&`, then `||`. As in SQL, a comparison with a `null` column is neither true nor false, so `!(u.age == $$)` leaves out rows whose `age` is null, like `u.age != $$`.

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
await context.saveChanges();
```

### IN Clause Queries

```javascript
const ids = [1, 2, 3];
await context.User.where(u => u.id.any($$), ids).toList();
await context.User.where(u => $$.includes(u.id), ids).toList();

// Both produce: SELECT … FROM User WHERE id IN (?, ?, ?)
```

### LIKE Queries

```javascript
// Starts with
await context.User.where(u => u.name.like($$), "John%").toList();

// Contains
await context.User.where(u => u.email.like($$), "%@example.com%").toList();

// Produces: SELECT … FROM User WHERE name LIKE ?
```

### Complex Queries

```javascript
const activeUsers = await context.User
    .where(u => $$.includes(u.role_id), [1, 2, 3])
    .and(u => u.active == $$, true)
    .and(u => u.created_at > $$, lastWeek)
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

## `any()` and `includes()`: which one where

| Call | Question |
|---|---|
| `await context.User.any(u => u.email == $$, email)` | Is there a row? The dbset method, `true` or `false` |
| `context.User.where(u => u.id.any($$), [1, 2, 3])` | Is the column's value in the list? Inside a condition |
| `context.User.include(u => u.Posts)` | Load the related rows too. The dbset method, without an `s` |
| `context.User.where(u => $$.includes(u.id), [1, 2, 3])` | Is the column's value in the list? Inside a condition, with an `s` |

The dbset methods are in `QueryLanguage/queryMethods.js`. `QueryLanguage/queryScript.js` reads the conditions; `isFunction()` there names the
functions they may call: `any`, `like` and `ilike`.

---

## Quick Reference

| What You Want | Correct Syntax |
|---------------|----------------|
| Create entity | `context.User.new()` |
| Add to context | `context.User.add(entity)` |
| Find by ID | `await context.User.findById(1)` |
| Find multiple IDs | `await context.User.where(u => $$.includes(u.id), [1,2,3]).toList()` |
| Search text | `await context.User.where(u => u.name.like($$), "John%").toList()` |
| Complex filter | `await context.User.where(u => u.active == $$, true).and(u => u.age > $$, 18).toList()` |
| Is there one? | `await context.User.any(u => u.email == $$, email)` |
| With its related rows | `await context.User.include(u => u.Posts).toList()` |

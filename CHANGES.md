# MasterRecord Changelog

## v1.62.1 — PostgreSQL connections that are closed twice, or dropped with their database

Tested on SQLite, PostgreSQL 16 and MySQL 8.4. No app has to change.

| | Before | Now |
|---|---|---|
| `close()` of a context that was still open at `closeAll()`, on PostgreSQL, as when an app stops while it answers a request | threw "Called end on pool more than once" | closes it |
| `ensureDeleted()` on PostgreSQL and MySQL | left the connection of its own context open. PostgreSQL then cut it off and logged two errors | the idle connections of the database are closed first |

## v1.62.0 — what the last projects still needed SQL of their own for, and a leak of the database settings

Tested on SQLite, PostgreSQL 16 and MySQL 8.4.

**Update soon if your app sends an object that it has given to `add()`.** `add(row)` wrote its notes on the object where `JSON.stringify()` sees them, the context among them, and with it the settings of the database: host, user and password. `const row = { … }; ctx.Card.add(row); await ctx.saveChanges(); return this.returnJson(row);` sent them to the browser. Rows that were read, made with `new()` or given back by `insert()` never had this. Now the notes cannot be seen, on every row, and a context says only its name in JSON and in a log. If such an answer could reach anybody, change the password of that database after the update.

**Queries**

- **Values that are worked out from the row**, in `where()`, `orderBy()` and its siblings, `sum()` and the like: `(r.nickname ?? r.name) == $$`, `r.title.length > 80`, `r.email.toLowerCase() == $$`, `(r.a + r.b) * 2`. `orderBy('t => t.due_at ?? t.created_at')` sorts by one, `orderByDescending('r => r.id == $$', id)` puts the rows first that a condition holds for.
- **`whereExists(other, '(c, v) => v.card_id == c.id && v.person == $$', name)`** and `whereNotExists()`: rows that have, or have not, a row like it in another table. `other` can be a table, a query or a join.
- **`pick('c => c', { … })`** takes every column of a table, also of one in a join, and a named one can be a value or a condition: `{ at: 'c => c.due_at ?? c.created_at', mine: ['c => c.owner_id == $$', me] }`.
- **`takePer(1, 'm => m.chat_id')`**: the first rows of each group, in the order of the query.
- **`aggregate()` without `groupBy()`** gives one object for all rows. What is added up can be a value, `['sum', 'o => o.pieces * o.price']`, and `when` a condition, `{ when: ['o => o.due_at < $$ && o.done == false', now] }`.

**Joins**

- **On a condition**, with more than one pair of columns: `cards.join(ctx.Board, '(c, b) => c.board_id == b.id && c.room_id == b.room_id')`.
- **`where()` over several tables**, also with `||`: `.where('(c, b) => c.owner_id == b.owner_id || b.open == $$', true)`.
- **`groupBy()` and `aggregate()`**, `sum()`, `avg()`, `min()`, `max()`, `countDistinct()`, `distinct()`, `exists()` and `forUpdate()` on a join, `whereExists()` on a join, and a join as the value of `.any($$)`.

**Updates**

- **`executeUpdate(values, { returning: true })`** and `executeDelete({ returning: ['c => c.id'] })` give the rows that were written. In one step, so of two who take the same job one gets it: `const [job] = await ctx.Job.where('j => j.id == $$ && j.state == "ready"', id).executeUpdate({ state: 'running' }, { returning: true })`.
- **`upsert(rows, { on, update: false, returning: true })`** gives the rows that were not there yet.
- **Limits and more operations:** `{ credits: { decrement: 5, floor: 0 } }`, `{ increment: 1, ceiling: 10 }`, `{ multiply: 4 }`.
- **From the row:** `{ total: { from: 'o => o.pieces * o.price' } }`, and by a condition: `{ state: { when: 'j => j.tries >= 3', then: 'failed', else: 'ready' } }`.

**Transactions and the database**

- **`ctx.on('writing', async ({ kind, tables }) => …)`** is awaited before every write, also those without tracking. An error in it stops the write.
- **`transaction(fn, { readOnly: true })`**: the database refuses a write in it.
- **`transaction(fn, { lock: 'write' })`** for one that reads and then writes, accepted on every engine. SQLite takes its write lock at once; PostgreSQL and MySQL lock the rows that you read with `forUpdate()`, which now takes the write lock on SQLite too.
- **`advisoryLock(name, { wait: 0 })`** says `false` when somebody else has the lock, at once or after so many milliseconds.
- **`ctx.database.rows('old_table', { where, orderBy, take })`** reads a table that no class describes, `databaseExists()` asks for the database, `isSameAs(other)` says whether two contexts share it, and `env({ …, readonly: true })` opens a SQLite file read-only.

**Repairs**

| | Before | Now |
|---|---|---|
| A script that is done, on PostgreSQL and MySQL | the process went on for up to 90 seconds, also after `close()`: connections that nobody used kept it | ends |
| A connection of PostgreSQL that is lost inside a transaction, as when the server restarts | ended the whole process | the transaction fails, and the next one gets a new connection |
| A `beforeSave()`, `afterSave()`, `beforeDelete()` or `afterDelete()` hook, or a handler of `savingChanges` or `savedChanges`, that writes with the same context, such as a row in a log | the save waited for the hook and the hook for the save: forever, and with them everything else that writes on this connection | it writes, a hook as part of the save. `saveChanges()` in it is an error that says why |
| `close()` while the context still connects | the connection was opened all the same, and nobody closed it | it is closed |
| `createDatabase()` that the server refuses | a line in the log, and the migration went on | an error that says why |
| PostgreSQL without a password: a server that trusts the user, or a `.pgpass` file | "password is required" | connects |
| "Auto-converting number 5 to string" | for every value of every row, with the value | once for a column, without the value |
| SQLite with `connection: ':memory:'` | a file named `:memory:` in the project, with what the last run left in it | a database in memory, one for each context |
| `syncTable()` and a `check()` that the table does not have | nothing said | the log names the rule; `addCheck()` adds it |
| Many rows at once on SQLite | the same statement was prepared for each row | prepared once: about a third faster |

**Indexes, sorting and copies**

- **`await ctx.database.backup(file)`** copies the SQLite database into a new file while others read and write it: one moment of it, with the rows that are still in the `-wal` file and nothing of a transaction that is open. It never writes over a file, and it leaves no half file when it fails. On PostgreSQL and MySQL it is an error that names `pg_dump` and `mysqldump`.
- **`await ctx.database.size()`** says how many bytes the database takes on disk, on every engine.
- **An index over what a row counts as.** A key of a composite index can be `{ column: 'tenant_id', ifNull: 0 }`, so that rows without a value count as one, and `{ column: 'name', lower: true }`, so that `Ann` and `ann` are the same. `ifNull` takes a value, another column, or a list of them. It works in `static compositeIndexes`, `compositeIndex()` and `createCompositeIndex()`, with `add-migration` and in scripts, on all three databases (MySQL 8.0.13 or newer). See [the migrations guide](docs/MIGRATIONS_GUIDE.md#an-index-over-what-a-row-counts-as-1620).
- **Conditions of a partial index and of a guard** take `greaterThan`, `atLeast`, `lessThan`, `atMost`, `in` and `notIn` too.
- **`orderBy(t => t.due_at, { nulls: 'last' })`** says where rows without a value go, also in `orderByDescending()`, `thenBy()`, `thenByDescending()` and after a `join()`. Without it they come first on SQLite and MySQL and last on PostgreSQL, as before.
- **A conditional aggregate takes a range:** `{ when: { due_at: { atLeast: from, lessThan: to }, closed_at: { isNull: false } } }`.
- **`listIndexes()`** gives the text of an expression key as `expression`. On a Mac, MySQL keeps the name of a table in small letters once it has a unique index over an expression; `listIndexes('BigTable')` finds it.
- **`upsert()` of rows that come with their own ids, on PostgreSQL:** the next new row failed with `duplicate key value`. It gets a free id now, as after `insert()`. Moving rows from one database to another needs no statement of your own for that any more.
- **`close()` with a `beginTransaction()` that was neither committed nor rolled back** takes it back. It stayed open on the shared connection, and every later write of the app waited for it until a restart. `transaction(fn)` always ended itself.

## v1.61.0 — every fault that we know of, in one version

Tested on SQLite, PostgreSQL 16 and MySQL 8.4: each repair has a test that fails on 1.60.3, on every database that it concerns. For migrations that is up, down, the script and a new database.

**Queries and saves**

| | Before | Now |
|---|---|---|
| A change inside an owned value: `row.address.city = 'Paris'` | not saved on PostgreSQL and MySQL, and on no database for a row that was saved before | saved |
| A save that failed, made again once its cause is gone | rows got keys that others had by then, links pointed at rows that do not exist, and a changed row with a `rowVersion()` was refused | writes every row and link once |
| A parent and its children removed in one save | failed when the parent was removed first | any order works |
| A child that was given to another parent, when the old parent is removed | removed too, when it was loaded | stays |
| `bulkDelete()` of a class with a query filter or a type column | also removed rows that the class does not see | keeps to them |
| A clause beside `raw()`, such as `where()` | left out without a word: `sum()` was that of the whole table | an error |
| A row that is removed before it was ever saved | an error: there was no such row | is left out. When you gave it a key, the row of that key is deleted, if there is one |
| `reload()` | kept old foreign keys, and did not find a row that a query filter hides | reads them all |
| A value of another kind than its column: a number for a `string()`, a `Date` for a `bigint()` or a `concurrencyToken()` | was stored and compared in another form on each database | has the form of the column, in a save and in a condition. A date column on SQLite and MySQL is a text, and keeps the form that you give it |
| A text in the lambda itself with a quote, a point, a bracket or `$$` in it | could change what the condition means, or fail | means what it means in JavaScript |
| A lambda whose parameter is called `user`, `order` or `group` | failed | works |
| `min()` and `max()` of a text, booleans in `groupBy()`, averages on MySQL, sums larger than an integer on PostgreSQL | a number or `NaN`, 0 and 1, four decimals, an error | the text, `true` and `false`, every decimal, the sum |
| A `bigint()` above 2^53, on SQLite and MySQL | the nearest number that JavaScript has | the value as it is |
| `computed()` and `defaultSql()` values after the save of several rows | only the save of one row had them | every row has them |
| `computed()` values after the save of a changed row | the old value stayed in memory | the new one |
| `belongsTo().primary()`, a row whose key is that of its parent | an insert failed on PostgreSQL, and no row could be read on SQLite and MySQL | works, also as one part of a key |
| The column of a relation by its own name, `team_id`, in `pluck()`, `thenBy()`, `max()` and the like, `groupBy()`, `pick()`, `join()`, `executeUpdate()` and `upsert()` | an error, unless the class declares it too | works |
| A `manyToMany()` link that is made and taken away before the save, or the other way round | written anyway, or refused as a duplicate | the last word counts |
| `count(condition)`, and `count()` after `raw()` | a wrong number: the condition was left out | counts the rows that the condition matches, or the rows of your SQL |
| `last()` and `bulkDelete()` with a composite key | looked at its first column only: `bulkDelete()` removed other rows too | `last()` sorts by all of it. `bulkDelete()` is an error that names `executeDelete()` |
| A subquery with `take()`, on MySQL | failed | works |
| A number with a fraction, or one that is too large, beside an `integer()`, on PostgreSQL | failed | is compared, as on the other databases |
| A number given as text beside a sum, `r.n + 1 >= $$` with `'2'`, on SQLite | was never true | is compared as a number |
| Rows that come with their own keys, saved several at once on MySQL | got the wrong keys in memory | keep theirs |
| A `tablePrefix` with a key of text, `manyToMany()`, `hasManyThrough()`, a query filter or a composite index | was not found, or left out without a word | works |
| Seeds: of a type that extends another one, `when()` and `upsert()` after a second `seed()`, and a `seedFactory()` | the row was one of the base type, other rows were marked, and every `add-migration` found new ones | each has its type, its own rows and stays the same |
| A PostgreSQL user who may use a schema but not make one | could not connect | connects, and may make tables in it |

**Migrations**

| | Before | Now |
|---|---|---|
| A `belongsTo()` that comes to a table that exists, goes from it, or gets another `onDelete` | the column changed and the foreign key did not. A column that the class still declares kept its foreign key | the foreign key and its index come and go too. `addForeignKey()` and `dropForeignKey()` work on SQLite |
| The foreign key of a `belongsTo()` in a context with a `tablePrefix`, or to a type that extends another one | named a table that does not exist: SQLite refused every row, PostgreSQL and MySQL the table | points at the table that keeps the parent |
| `stopCascadeOnDelete()` that comes to a `hasMany()` or `hasOne()`, or goes from it | "No changes detected" | the foreign key follows |
| A `string()` that gets a length, or another one | "No changes detected" | the column follows |
| A composite index that gets other columns, another order, `unique` or `where` under the same name | "No changes detected" | it is made again, and `down()` brings the old one back |
| A class that is no longer in the context | nothing was said | `add-migration` names it and writes the `dropTable()` in a comment |
| A migration of a [script](docs/MIGRATIONS_GUIDE.md#migration-commands) that fails in a shell which goes on after an error | was recorded as applied, with only a part of it done | is taken back as a whole on SQLite and PostgreSQL, is not recorded, and none after it runs |
| A new database whose `update-database` stopped halfway | a rename in a later migration failed the next time: you had to begin again | goes on from where it stopped |
| `script --idempotent` on PostgreSQL, of a migration with a `SELECT` of its own | failed when it ran: `query has no destination for result data` | works |
| `alterColumn()` between a number or a boolean and `json()`, or with a default that has no form in the new type, on PostgreSQL | failed | works |
| `alterColumn()` of a primary key on MySQL | failed: `Multiple primary key defined` | works |
| `alterColumn()` with only a name and a type | made the column required and took its default away on MySQL, and took the column from the class on SQLite | changes the type and nothing else |
| `alterColumn()` that makes a column required and gives it a `default`, on PostgreSQL and MySQL | failed when a row had no value | those rows get the default, as on SQLite |
| Renaming or dropping a column that a `check()` or a computed column names, on MySQL | failed | works |
| Rows that `seed()` gives an id, on PostgreSQL | the next new row failed: `duplicate key value` | gets a free id. A row that you save with its own id moves the counter forward only |
| `seed()` of an object or a list, and of a text with a backslash on MySQL | `[object Object]`, and the backslash was gone | JSON, and the text as it is |
| `boolean().default(1)` | was `false` on SQLite and PostgreSQL | is `true` |
| A new database, when a column with a `check()` goes and another one of that name comes with a type that the rule does not fit | failed on PostgreSQL | works |
| A default for `text()`, `json()` and the date types, on MySQL | failed | works. An object or a list is a default too |
| `decimal()` on MySQL | kept no decimals: 12.5 was 13 | ten of them. `decimal(12, 2)` says how many, on PostgreSQL and MySQL |
| [`syncTable()`](docs/MIGRATIONS_GUIDE.md#a-table-that-is-there-already-synctable), and `createTable()` of a table that exists | lost defaults and computed columns on MySQL, set no default on PostgreSQL, and on SQLite made new columns without a type or default and dropped columns that the class does not have | the table follows its class, and no column is dropped. A default that the class does not have goes |

**Look at these before you update**
- **Run `add-migration` once right after the update, before you change a class.** It now finds lengths, composite indexes, foreign keys and classes that are gone, also from changes that you made earlier, and puts them in a migration of their own. Read it, and run it like any other. "No changes detected" means that there was none.
- **What it cannot find is a change whose migration has run already.** So a `belongsTo()` that came to a table earlier can still lack its foreign key and index. [How to repair that](docs/MIGRATIONS_GUIDE.md#what-older-versions-left-out).
- **A clause beside `raw()` is an error.** Put the condition into the SQL.
- **A number that you compare with a text column is compared as text** on every database, as PostgreSQL already did.
- **SQLite files that an older version wrote** hold a number in a text or date column with `.0` at its end: `'1700000000001.0'`. New rows do not have it, and a condition with `==` does not find the old ones.
  For each such column that you give whole numbers: ``UPDATE "Post" SET "at" = CAST(CAST("at" AS INTEGER) AS TEXT) WHERE "at" = CAST(CAST("at" AS INTEGER) AS TEXT) || '.0'``. It changes nothing the second time.
- **A script has a transaction around each migration** on SQLite and PostgreSQL. For a tool that has one of its own, use `--no-transactions`.
- **New `decimal()` columns on MySQL are `DECIMAL(38,10)`**, so their text has ten decimals: `'12.5000000000'`. Columns that are there stay as they are.
- `alterColumn()` on SQLite no longer takes what you leave out from the class.
- `raw().last()` is an error: it gave the first row of the SQL. `take(0).exists()` and `take(0).any()` are `false`.
- A changed row of a class with a `computed()` column costs one more query for each save, not for each row. A tree of rows in one table is removed level by level, with one `DELETE` for each.
- **A `binary()` column that becomes a text one, on PostgreSQL,** gets the text that its bytes are. Before, it got their hexadecimal form (`\x6869`). Bytes that are no text stop the migration, and nothing has changed.

## v1.60.3 — generated migrations that change a rule, a default, a computed value, a type or what is unique

Tested on SQLite, PostgreSQL 16 and MySQL 8.4: up, down, the script and a new database.

**Fixed**

| | Before | Now |
|---|---|---|
| A new database, when one migration changes a column and a later one drops it, on MySQL and PostgreSQL | `update-database` failed: there is no such column | works. The change is skipped, and the log says which migration drops the column |
| A new database, when a migration renames a column | failed on every database: the table has the new name already | works, also when an earlier migration adds the column, changes it or gives it an index under its old name |
| A `check()` that changes | the migration ran and the table kept the old rule, on every database | the new rule takes its place, and `down()` puts the old one back |
| A `computed()` whose expression changes | only MySQL followed. SQLite and PostgreSQL kept the old one | every database follows, and works the values out again |
| A `check()` or `computed()` that comes to a column that is there, or goes from it | `add-migration` found no changes | it writes them |
| A `default()` or `defaultSql()` that comes to a column that is there, or goes from it | `add-migration` found no changes. When another change took the default along, PostgreSQL kept it | it writes them, and every database follows. Rows that are there keep their values |
| A `unique()` that comes to a column that is there | on PostgreSQL the migration ran and the column was not unique | it is. When a value is in more than one row, the migration stops, says which column it is, and changes no row |
| A `unique()` that goes | the column stayed unique on PostgreSQL and MySQL | it no longer is |
| A `unique()` column that goes, on SQLite | failed: `cannot drop UNIQUE column`. And `down()` could not bring one back | works |
| A `unique()` column that gets another type, on MySQL | one more unique index each time: `email`, `email_2` | the one it has |
| A new database, with a full-text index or a guard over a column that a later migration drops or renames | failed: the index on PostgreSQL and MySQL, the guard on MySQL. On the other databases they came, and refused every row until a migration took them away | works. The index comes over the columns that stay, and a guard that cannot do without the column is skipped. The log says so |
| A [script](docs/MIGRATIONS_GUIDE.md#migration-commands) for SQLite that makes a table again, when a row does not fit the new one | the `sqlite3` shell went on after the error, up to the statement that drops the old table, and its rows were gone | the table is as it was |
| `down()` of a migration that gives a column another type, on SQLite | the column kept the new type | it gets the old one back |

**New: `addCheck()` and `dropCheck()`** change the rules of a table that exists, on every database. `add-migration` writes them. A rule without a name is found by what it says: its columns, values and comparisons, and their order.

```js
await this.dropCheck({ tableName: 'Order', name: 'qty', check: 'qty > 0' });
await this.addCheck({ tableName: 'Order', name: 'qty', check: 'qty > 0 AND qty < 100', checkName: 'ck_order_qty' });
```

A wrong column name is an error as before, and on SQLite `alterColumn()` now says so too.

**Look at these before you update**
- **Migrations that are there already do not change.** Where one changed a `check()`, or a `computed()` on SQLite and PostgreSQL, the database still has the old one. [How to repair that](docs/MIGRATIONS_GUIDE.md#what-older-versions-left-out).
- **A new rule is an error when a row breaks it.** Correct the rows first, in the same migration if you like.
- **The next `add-migration` may find a `default()` that came to a class or went from it earlier.** Until now it did not see one that came or went by itself. What to do: run `add-migration` once right after the update, before you change a class, so that it gets a migration of its own. Read it, keep it and run it like any other. It changes what new rows get, and no row that is there. When it says "No changes detected", there was none to find.
- **It does not find one when a migration for something else came after it.** Then the column still has no default, or the old one, in databases that were there. [How to repair that](docs/MIGRATIONS_GUIDE.md#what-older-versions-left-out).
- **`unique` in `alterColumn()` now does what it says on every database**, also in a migration that is there already and has not run yet. On PostgreSQL a `unique()` that came with an older version is still missing where the migration has run; so is one that went still there, on PostgreSQL and MySQL. [How to repair that](docs/MIGRATIONS_GUIDE.md#what-older-versions-left-out).
- **`alterColumn()` on SQLite now does what you pass**, as on MySQL and PostgreSQL. Before, it made the whole table again from the class. When you pass only the name and the type, without `nullable`, it is still the class that counts.
- A migration of your own that leaves out `default` or `defaultSql` in `alterColumn()` takes the default away, on SQLite and now on PostgreSQL too. MySQL always did.
- On PostgreSQL a computed column whose expression changes is dropped and added again, for PostgreSQL 16 cannot change it. It becomes the last column of its table. Its indexes, rules and foreign keys come back with it; a view that uses it stops the migration.
- On MySQL, databases where a `unique()` column got another type have indexes such as `email_2`. They do no harm but cost time at every save: `await this.dropIndex({ tableName: 'User', indexName: 'email_2' })`.

## v1.60.2 — generated migrations that change a column

Tested on SQLite, PostgreSQL 16 and MySQL 8.4: up, down, the script and a new database.

**Fixed**

| | Before | Now |
|---|---|---|
| A column that gets another type, on SQLite | every index and trigger of its table was gone, without a word, unique indexes too | they stay |
| The same when another table points at that table | no row could be added to the other table any more: `no such table: main._temp_alter_column_update`. Triggers and views that name the table failed too | works |
| `defaultSql()`, `check()` and `computed()` of a column added to a table that exists | lost: the column came as an ordinary one | the column has them. When it goes, `down()` brings it back with them |
| A `defaultSql()` or `computed()` column that gets another type, on MySQL | the default went, and the computed column became an ordinary one | both stay |
| A `computed()` column that gets another type, on PostgreSQL | failed | works |
| A new database, when one migration adds an index to a column and a later one drops that column | `update-database` failed: there is no such column | works. The index is skipped, and the log says which migration drops the column |

An index over a column that is missing for any other reason, such as a wrong name, is an error as before.

**Look at these before you update**
- **Migrations that are there already do not change.** One that added a column with `defaultSql()`, `check()` or `computed()` still adds it without. Put them in the migration, or in databases where it has run [add them by hand](docs/MIGRATIONS_GUIDE.md#what-older-versions-left-out).
- **SQLite databases where a column got another type** with an older version may miss indexes and triggers, and other tables may name a table that is gone. [How to find and repair that](docs/MIGRATIONS_GUIDE.md#what-older-versions-left-out).
- On SQLite a unique index now stays when its table is made again. When the change makes two values the same, the migration stops and nothing has changed. Before, the index vanished.
- On SQLite, inside a transaction of your own, `alterColumn()` and `syncTable()` refuse to make a table again that others point at. Before, that deleted the rows that point at it. `update-database` is not affected.
- `alterColumn()` does not change a `check()`: the one the table has stays. Only when SQLite makes the table again for another change does it take the one of the class.
- MySQL refuses a `check()` of a column that names another column. Such a migration now fails there; before, the rule was left out.

## v1.60.1 — generated migrations that change a relation or an index

Tested on SQLite, PostgreSQL 16 and MySQL 8.4: up, down, the script and a new database.

**Fixed**

| | Before | Now |
|---|---|---|
| A new database on MySQL, when a later migration adds an index to a table of an earlier one | `update-database` failed: `Duplicate key name` | works. `createIndex()` and `createCompositeIndex()` skip an index whose name the table has already, and log that. SQLite and PostgreSQL always did |
| A `belongsTo()` that you remove from the class | its column stayed in the table, without a word. The same in `down()` of a migration that adds one | the column goes, with its foreign key and its indexes |
| The same with the key declared as a column too: `author_id` and `belongsTo('Author', 'author_id')` | failed on SQLite and MySQL: the foreign key still needed the column | works, also with a migration that an older version generated |
| Both added to a table that exists | the column came without its foreign key, when it was declared first | has it |
| `belongsTo('Author', 'author_id')` that becomes `belongsTo('Author', 'writer_id')` | failed on MySQL and PostgreSQL | `author_id` goes and `writer_id` comes. If you mean the same column, use `renameColumn()`: the migration says how |
| `onDelete()`, `stopCascadeOnDelete()` and `excludeForeignKeyFromMigrations()` of a relation added to a table that exists | ignored: the key was made with `ON DELETE CASCADE` | followed |
| An indexed `string()` that becomes a `text()` without an index, on MySQL | failed: `BLOB/TEXT column … used in key specification without a key length` | the index goes first |
| `belongsTo('Author').index()` | failed on every database: there is no column `Author` | the index is on `author_id` |

**Look at these before you update**
- **Removing a relation now deletes its values.** Read the generated migration before you run it, as with every `dropColumn()`. A column that the class still declares stays, with its values.
- When only the relation goes and its column stays, so does the foreign key, as before. The migration says so. On MySQL and PostgreSQL drop it with `dropForeignKey()`.
- Migrations that are there already do not change. A column that one of them left behind is still in the table: `await this.dropColumn({ tableName: 'Book', name: 'author_id' })` removes it.
- `masterrecord script` for SQLite: dropping the column of a relation needs SQLite 3.53, which comes with `better-sqlite3` 13. `update-database` works with every version.
- A foreign key that an older migration added to an existing table has `ON DELETE CASCADE`, also where the class says `onDelete('restrict')` or `stopCascadeOnDelete()`. On MySQL and PostgreSQL make it again with `dropForeignKey()` and `addForeignKey()`.
- A migration that failed because of `string()` to `text()` or `belongsTo().index()` has to be generated again: `remove-migration`, then `add-migration`.

## v1.60.0 — the newest packages

Nothing to change in an app. The whole suite passes on SQLite, PostgreSQL 16 and MySQL 8.4.

| | Before | Now |
|---|---|---|
| `glob` | 14 | 15 |
| `commander` | 14 | 15 |
| `better-sqlite3` | `>=12.6.2 <14` | the same; 13.2.0 is tested |
| `mysql2`, `pg` | 3.25, 8.22 | 3.27, 8.23.1 |

`glob` 15 lists files in another order than 14. Migrations are sorted by the time in their name wherever they are read, so they run in the same order as before.

## v1.59.1 — `lockTable()` waits for the write lock on SQLite

Tested on SQLite (journal modes `delete` and `wal`), PostgreSQL 16 and MySQL 8.4. Nothing changes on PostgreSQL and MySQL.

| On SQLite | Before | Now |
|---|---|---|
| `database.lockTable()` while another process has the write lock | failed with `SQLITE_BUSY` at once, whatever the `timeout` | waits up to the connection's `timeout`, then fails with `SQLITE_BUSY` |

- **Why:** it asked first whether the tables exist. That is a read, and SQLite does not wait for the write lock in a transaction that has read. Now it takes the lock first and looks for the tables after it.
- **Call it before the first read of the transaction.** After a read SQLite still cannot wait. `transaction(fn, { lock: 'immediate' })` takes the lock at the start and always waits. The guide says so now.
- A table that does not exist gives the same error as before. If the first table of the list exists and a later one does not, the write lock is already taken by then, and stays until the transaction ends.

## v1.59.0 — dropping an indexed column on MySQL, and deleting a row with many-to-many links

Both were tested on SQLite, PostgreSQL 16 and MySQL 8.4.

**Fixed: deleting a row deleted the rows it was linked to.** This happened when a `manyToMany()` or `hasManyThrough()` relation was loaded, on every database:

```js
const post = await ctx.Post.include(p => p.tags).where(p => p.id == $$, 1).single();
await post.delete();      // before: deleted the post and its tags, also for other posts. Now: the post and its links
```

**Fixed: migrations that drop a column with an index**

| | Before | Now |
|---|---|---|
| `update-database` with a generated migration that drops an indexed column, on MySQL | failed: `Can't DROP 'idx_…'` | works, also with a migration that an older version generated |
| The same for a column in a unique index with other columns, on MySQL | failed when the other values repeat: `Duplicate entry` | the index goes with the column, as on SQLite and PostgreSQL |
| Dropping the last index that a foreign key can use, on MySQL. Often in `down()` | failed: `needed in a foreign key constraint` | the foreign key first gets an index of its own |
| A new index with the name of one that goes, on every database | was made and dropped again, without a word | stays |

**Changed: look at these before you update**
- On MySQL, `dropIndex()` and `dropCompositeIndex()` skip an index that does not exist and log that. Before, they threw. SQLite and PostgreSQL always skipped it.
- If a migration failed halfway on MySQL because of this, update and run `update-database` again. Columns and indexes that are gone are skipped. An index that the same migration already made is not: drop it first (`Duplicate key name`).
- Migrations that were applied are not changed. If one of them moved the name of an index to another column, look whether the table has that index: `await ctx.database.listIndexes('User')`.

## v1.58.0 — the older faults that were left

All of it was tested on SQLite, PostgreSQL 16 and MySQL 8.4.

**Fixed: saves and queries**

| | Before | Now |
|---|---|---|
| A change to a new row between its INSERT and the end of the save, by a hook or by other code | lost, and the row looked saved | stays, and the next save writes it |
| A new row whose only values are `null`, or that has none | the insert failed | saved |
| `where(r => r.name == 'null')` | found the rows without a name | looks for the word. `== null` finds rows without a name, as before |
| `where(r => r.id == $$, 5n)` | threw on the BigInt | works |
| A column called `order`, `group` or `select` on SQLite, and one called `order` on MySQL | syntax error, or "unknown column" | works, also in migrations and full-text indexes |
| `toObject({ depth: 0 })` | gave the relations too | gives the columns only |
| `stopCascadeOnDelete()` on `hasMany()` or `hasOne()` | did nothing: the children went with their parent | they stay with an empty key. When their key is required, the parent cannot be deleted |

**Fixed: `.cache()`**

| | Before | Now |
|---|---|---|
| A row from Redis | a plain object, without `save()` and relations | a row like any other |
| Rows read before a change of their table, arriving after it | cached, and given until the TTL was over | not kept |
| Several processes on Redis with `ioredis` | did not hear of each other's changes, and gave old rows for up to 30 seconds | hear of them |

**Fixed: databases and migrations**

| | Before | Now |
|---|---|---|
| `script` for an empty database | wrote SQL that did not run, or failed | writes what `update-database` would run |
| `script` with a migration that uses `this.context.execute()` or the model | really wrote to the database | puts it in the script |
| `update-database-restart` | ran every `up()` again and recorded nothing | takes all migrations back, applies them again and records them. Needs `--force` |
| `remove-migration` | left the changes in the snapshot, so the next `add-migration` found none | takes the snapshot back |
| `generateCreateScript()` | left out the indexes | has them |
| `ensureCreated()` after `ensureDeleted()` on one context, on SQLite | threw | works |

**Changed: look at these before you update**
- **A change made during a save is written by the next save.** That includes a change that `afterSave()` makes to its own new row. Before, it was dropped without a word.
- **`stopCascadeOnDelete()` on `hasMany()` or `hasOne()`** changes the foreign key of tables made from now on. A table that exists keeps `ON DELETE CASCADE`, so its children still go. On PostgreSQL and MySQL change it in a migration, with `dropForeignKey()` and `addForeignKey()`.
- `update-database-restart` stops without `--force`, because every row in the tables goes.
- `add-migration` puts one comment line at the end of the migration. `remove-migration` needs it. For a migration without it, the command asks you to take the snapshot back from version control, as before.
- `script` writes the SQL alone to stdout. Everything else it says goes to stderr. It stops at a migration that adds a row through the model without its key, because only the database gives that key: use `this.seed()` there.
- A row without the key that it must bring itself, such as a `code`, fails with the message of the database and no longer with "No columns to insert".
- On SQLite, column names stand in `[brackets]` in the SQL. That matters only to code that compares the text of statements.
- `toObject({ depth: 0 })` and conditions with `'null'` in quotes give other results, as the table says.
- An own cache in `_queryCache` works as before. With a method `stamp(table)`, its result comes back as the last argument of `get()` and `set()`.

## v1.56.0 — a query keeps its conditions when it is asked again, and `search({ in })` looks only where it says

Both mistakes were silent. Everything here was tested on SQLite, PostgreSQL 16 and MySQL 8.4.

**Fixed: asking a query twice.** Every call that ended a query emptied it, so the second call ran without the conditions, and a delete reached every row.

```js
const old = ctx.Card.where(c => c.age > $$, 90);
await old.count();
await old.executeDelete();      // before: deleted every card. Now: the old ones
```

| | Before | Now |
|---|---|---|
| `await q.count()`, then `await q.toList()` | every row of the table | the same rows, asked again |
| `await q.count()`, then `await q.executeDelete()` or `executeUpdate()` | wrote every row | writes what `q` says |
| `await q.orderBy(…).take(20).toList()`, then `await q.count()` | counted every row | counts what `q` says, not only the page |
| The same query as a subquery twice | threw "already used" | works |
| A `join()` asked twice | lost its conditions | the same rows |

This holds for every way a query ends: `count`, `exists`, `any`, `first`, `last`, `single`, `find`, `toList`, `toObjectList`, `pluck`, the aggregates,
`executeUpdate` and `executeDelete`. Every clause gives a new query now and leaves the one it was called on alone. A clause whose result is thrown away
still counts: `q.and(…); await q.toList();`. See [Using a query more than once](./docs/METHODS_REFERENCE.md#using-a-query-more-than-once).

**Fixed: `search({ in: ['title'], … })` on SQLite and PostgreSQL** also found words of every other column of the index. Now it looks in the columns that
`in` names, and only their words count for the rank. Existing indexes keep working:

| | What a search in some of the columns needs |
|---|---|
| SQLite | nothing |
| PostgreSQL | nothing. With an index made before this version it is slow when very many rows match, until `rebuildFullTextIndex()` in a migration. Quickest are the first three columns of the index |
| MySQL | a `FULLTEXT` index on exactly these columns, as before. The error now says so and shows the call that makes one |

On 50,000 rows of about 5,000 letters on PostgreSQL, a search in the title takes 1 ms for a rare word and 0.3 s for a word that every row has; all
columns take 1 ms and 0.3 s. See [Searching some of the columns](./docs/FULL_TEXT_SEARCH.md#searching-some-of-the-columns).

**Also fixed**
- `where(a).and(b).where(c)` gave its values to the wrong conditions on SQLite and MySQL, and so found the wrong rows. A query that starts with `and()` was a syntax error.
- `rebuildFullTextIndex()` without `config` on PostgreSQL keeps the config of the index. It rebuilt the rows as `'english'`, whatever the index had.
- A second `createFullTextIndex()` with other columns on PostgreSQL left the existing rows with the words of the old ones.

**Changed: look at these before you update**
- Two queries started from one variable, both before either is asked, throw: `const a = q.and(…); const b = q.and(…); await a.toList();`. Before, the
  first had the conditions of both and the second none. Ask the first one before you start the second, or start each from the context.
- A second `orderBy()` or `orderByDescending()` replaces the first. Add a column with `thenBy()`.
- `executeUpdate()` and `executeDelete()` after `take()` or `skip()` throw. They ignored the limit and wrote every row that matched.
- On a set kept in a variable, `const cards = ctx.Card`: `cards.asNoTracking().toList()` no longer makes the later queries of `cards` untracked, so
  their rows are saved when they change. `cards.ignoreQueryFilters()` on a line of its own holds for every later query of `cards`, not only the first.
- `search()` refuses a name in `in` that is not a column of the model.
- PostgreSQL: a column that is not in the full-text index is an error in `in`. It was ignored.

## v1.55.0 — older faults that lost or mixed up data

All of it was tested on SQLite, PostgreSQL 16 and MySQL 8.4.

**Fixed: data that was lost, came from the wrong place or could not be saved**

| | Before | Now |
|---|---|---|
| A `Date` object on a new row | saved as `NULL` | saved as ISO 8601 text in UTC, as in every other kind of write |
| A `datetime()` column on PostgreSQL, and a `Date` in an update on PostgreSQL and MySQL | local time, so sorting and comparing went wrong | ISO text in UTC |
| `created_at` as `date()`, `datetime()` or `timestamp()` without a value, on PostgreSQL | the insert failed | the current time |
| A query filter in a `join()` | could test a column of the other table, so rows of another customer came back | tests its own table |
| `.cache()` with two databases or PostgreSQL schemas | gave the rows of the other one | each has its own entries |
| `.cache()` in a transaction | kept rows that a rollback took back | reads from the database and keeps nothing |
| `schema: 'x'` on PostgreSQL | used a table of the same name in `public` | uses `x` only |
| A partial index declared on the context or the class | made without its `where`, so a unique one held for every row | made with it |
| `raw()` on an entity whose query filter has a value, on PostgreSQL | gave the rows of every tenant | throws: call `ignoreQueryFilters()` first |
| `save()`, `delete()`, `attach()`, `remove()` with a row read by `asNoTracking()` | returned `true` and wrote nothing | write |
| `bulkSeed()` with rows of different columns | dropped the columns that the first row lacks | keeps them; a column that is left out gets its default |
| A saved child put into the `hasMany()` or `hasOne()` of a new parent | the save failed on a duplicate key | gets the new parent, in the same save |
| A variable in a condition, `u => u.email == mail` | compared with the word `mail` and found nothing | throws, and says to write `$$` |
| `u => u.active == true` on SQLite and MySQL | found nothing on SQLite, and the wrong rows on MySQL | finds the rows |
| `take(undefined)` | returned no rows | throws |
| `update-database-target` | kept the records of what it took back, so `update-database` never applied it again | takes the records along |
| `add-migration-all` | left the snapshot, so the next migration held the same changes | moves it on, as `add-migration` does |
| Seeds of a context | written into every new migration, so a row without a key was there twice | written once |

**Also fixed**
- `toObject()` sends no query. A relation that is not loaded is left out; a `manyToMany()` was in the object as a Promise. A class with a column called
  `values` works.
- `orderBy('name')` sorts by that column. Anything else that is no lambda throws before it reaches the database.
- A quoted text in `like('m%')` finds its rows, and an unknown function in a condition throws an `Error` and not a string.
- A foreign key declared as a column and by `belongsTo()` is one column, as the class declares it, and keeps its FOREIGN KEY.
- `alterColumn()` on PostgreSQL converts the values, for example from text to a number.
- On MySQL, a table whose name starts with a small letter (`ctx.tablePrefix = 'app_'`) can be read and saved.
- The generated `down()` drops the indexes that `up()` made, drops children before parents, and with `generateDownMigrations` removes the seeds.
- `enable-migrations-all` finds a context that imports `masterrecord/context`.
- `error.context.providedConfig` shows `***` in place of the password.
- Work on a closed context fails with "This context is closed", and `LOG_SQL=true` prints the statements by itself.

**Changed: look at these before you update**
- **Old dates.** Rows from before keep their text. On PostgreSQL this converts a `datetime()` column, and a second run changes nothing more:

  ```sql
  UPDATE "Event" SET "starts_at" = to_char("starts_at"::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  WHERE "starts_at" ~ 'T.*[+-][0-9]{2}:[0-9]{2}$';
  ```

  On MySQL only a `Date` in an update was stored that way. Put in the offset that your server process had, here `-04:00`:

  ```sql
  UPDATE `Event` SET `starts_at` = CONCAT(REPLACE(LEFT(CONVERT_TZ(`starts_at`, '-04:00', '+00:00'), 23), ' ', 'T'), 'Z')
  WHERE `starts_at` REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:.]+$';
  ```

- A `Date` in a number, boolean, binary or uuid column throws. A number given to a `date()`, `datetime()` or `timestamp()` column is stored as ISO text
  on PostgreSQL. A column that you made as a native `DATETIME` on MySQL refuses the `Z` of the ISO text.
- `schema: 'x'` no longer looks in `public`. For a table or an extension there, write `searchPath: 'x,public'`.
- A table that was made with a declared partial index still has the full one. Drop it and make it again in a migration. On MySQL, which has no
  partial indexes, declaring one throws.
- Conditions, `take()`, `orderBy()` and `raw()` throw where the tables above say so. Before, such a query gave no rows or the wrong ones.
- `error.context.providedConfig` no longer carries secrets, so read them from your own settings.
- `ctx.transaction()`, `save()` and queries on a closed context throw a `DatabaseConnectionError`; it was a `TypeError`.

**Not fixed.** `remove-migration` leaves the snapshot as it is and now says so. `script` for an empty database, `update-database-restart`, cached rows in
Redis, and a change that a hook makes between a new row's INSERT and the end of its save are as they were. The [guides](./docs/) say how to do without.

## v1.54.1 — `include()` works by itself; `mysql2` 3.25.0 or later, and MySQL passwords without TLS

**Fixed: `include()`, on SQLite, PostgreSQL and MySQL.** `ctx.Author.include(a => a.Posts).toList()` threw "Cannot read properties of undefined"
on SQLite and MySQL for a `belongsTo`, `hasOne` or `hasMany` relation, and on PostgreSQL the relation was not loaded. Only
`asSplitQuery().include()` worked. Now every `include()` works that way: after the main query, one query for each relation loads it for all rows.
So `take()` and `skip()` count the rows of the query, and no row comes back twice. `asSplitQuery()` changes nothing any more and may stand anywhere.

**Changed, with `include()`** (the first four were wrong with `asSplitQuery()` too)
- `include(a => a.Posts.where(…))`, and values given to `include()`, are refused. The condition was ignored, so all posts came back.
- `select()` without the key the relation needs is refused: `select(a => a.name).include(a => a.Posts)` said that nobody had posts. Select the key too.
- `asNoTracking()` and `asTracking()` hold for the included rows. The rows of an untracked query's `include()` were tracked, so a change to one was saved.
- With `cache()`, a query that includes a relation no longer gets the answer of the same query without it.
- `join()` after `include()` is refused: a join returns plain rows, and the relation was ignored.

**Security.** The lowest `mysql2` version is now 3.25.0. Before it, a value sent with `query()` could break out of its quotes on a server in
`NO_BACKSLASH_ESCAPES` mode, which is not MySQL's default ([CVE-2026-139877](https://github.com/advisories/GHSA-f763-mv98-7rv9)). Values in
MasterRecord's queries and in `ctx.query(sql, params)` go as prepared statements, which were not affected. The name given to
`ctx.database.advisoryLock(name)` was, and so is code that calls `query()` on the `mysql2` pool itself.

**Fixed, on MySQL.** `mysql2` 3.26.0 and later refuse some sign-ins that worked before, and a new install of 1.54.0 already got such a version:

> Server requested authentication using caching_sha2_password, which needs the server's RSA public key.

It happens to a user with a password (MySQL 8's default kind) on a connection without TLS, the first time that user signs in after the server
started. A context can now say what to do; before, it dropped both options and only `ssl` helped:

| In the environment config | |
|---|---|
| `"ssl": { … }` | the best answer for a database on another computer |
| `"serverPublicKey": "<PEM>"` | the server's key, which you have from the server itself |
| `"allowPublicKeyRetrieval": true` | take the key the server sends. Somebody between you and the server could send another key and read the password, so only for a database on the same computer or a private network |

Neither is on by itself: MasterRecord keeps the default of `mysql2`.

## v1.54.0 — two callers on one context: a save beside `transaction(fn)` is not part of it

**Fixed, on SQLite, PostgreSQL and MySQL.** Caller A has `ctx.transaction(fn)` open, and caller B, who shares the context but was not called from
`fn`, saves on it. B's save went into A's transaction:

| | Before | Now |
|---|---|---|
| A commits while B's save is running | B fails ("no such savepoint: mr_save_2", or "Cannot read properties of null"), and its next save fails on a duplicate key | B waits for A, then saves in a transaction of its own |
| A rolls back | B's rows are gone, although B's `saveChanges()` returned `true` | they are saved |
| A saves after B's `add()` | A writes B's row too: a rollback undoes it, and a bad row of B fails A | A leaves it to B |
| B calls `ctx.transaction(fn)` | "a transaction is already open on this context" | waits its turn |

The same goes for `insert()`, `executeUpdate()`, `executeDelete()`, `bulkUpdate()` and `bulkDelete()`. What `fn` calls is in its transaction as
before: directly, after an `await` or a timer, nested, from a hook, or through another context.

**Changed**
- `ctx.inTransaction` answers for the code that asks: `false` for B while A's transaction is open. So `ctx.inTransaction ? work() : ctx.transaction(work)`
  gives B a transaction of its own. `commit()`, `rollback()` and the savepoint methods refuse B too.
- Code in `fn` must not wait for a save that code outside `fn` makes on the same connection: that save waits for the transaction, so neither
  ends. This held for other contexts since 1.45.0 and holds for the same context now. An event handler registered before `transaction()` is
  outside; wrap it with `AsyncResource.bind()` in `fn` if it should be inside.

**What sharing a context still means.** Rows that were pending when `transaction()` was called are part of it, whoever added them: call
`saveChanges()` right after `add()`. B's reads and `ctx.query()` still run in A's open transaction. After `beginTransaction()` everything done with
the context is in that transaction, because there is no function to follow. One context for each request has none of these limits.

**Also fixed**
- Saves that overlap in one transaction (`Promise.all([ctx.saveChanges(), other.saveChanges()])`) take turns. They released each other's savepoints.
- `commit()` and `rollback()` wait for a save that is still running in the transaction.
- The first save of a context that is still connecting waits for a transaction another context has open. On PostgreSQL and MySQL it could join it.
- Closing a context inside its own transaction no longer leaves the transaction open.

A save takes as many turns of the event loop as before, and one through another context inside a transaction takes fewer.

## v1.53.0 — a saved row takes another parent, a parent's list links by its own key, and `add()` runs hooks

**Fixed: four ways a save lost a parent or a hook, without an error.**

| | Before | Now |
|---|---|---|
| `row.parent_id = parent` on a queried row | `parent_id` became NULL, also for a saved parent (an error on MySQL) | the parent's key |
| `row.Parent = new Parent()` on a queried row | nothing was saved | the new parent is saved first, then the row with its key |
| `add(row)`, save, then `row.parent_id = 2` or `row.Parent = …` | nothing was saved | saved, like an edit of any other column |
| `parent.Kids = [child]`, and the child's `belongsTo()` is not named after the parent's table | the child was saved with NULL | the parent's key |
| `beforeSave()`, `afterSave()`, `beforeDelete()`, `afterDelete()` of a row given to `add()` | never ran; only rows of `.new()` and queried rows had them | run once, for every row a save writes |

All of it works the same on SQLite, PostgreSQL and MySQL.

**Check your hooks before you update.** A `beforeSave()` that hashes a password or stamps a date runs for `add()` now. If you do that by hand
before `add()`, take it out, or it happens twice. Hooks also run for the new parents a save brings along and for the rows in a new row's lists, and
`this.__dirtyFields` names the fields a new row was given, on `add()` and `insert()` as on `.new()`.

**A saved row and its parent**
- What was given last counts, on the navigation or on the foreign key.
- `row.Parent` on a row you added and saved loads its parent, as on a queried row. It returned the model's definition method.
- A Promise (a forgotten `await`), an array or a date in place of a parent is refused when you assign it to a queried or added row.
- A hook of a changed row may give it a new parent.
- `attach(row, { parent_id: 2 })` works when the model has only the `belongsTo()`. It threw.
- A foreign key that is also declared as a column (`parent_id(db)` next to `Parent(db)`) is written once. PostgreSQL and MySQL refused every
  new row of such a model ("specified more than once"). A binary key in such a column is a key, not a parent.

**A parent's list**
- Two lists of one table (`Sent` by `sender_id`, `Received` by `receiver_id`) each use their own foreign key, when a list is saved and when it is
  read, and for `list.add()` and `list.remove()`. Reading and `list.add()` used the first `belongsTo()` to the table for both.
- The children get the key their parent has, also a text key you gave. A `hasOne()` need not be named after its table, and lists work with a table prefix.
- A child saved through its parent's list is a saved row afterwards: a later edit of the object is saved. It was lost.

**Also fixed:** a queried row whose `beforeSave()` sets a column stayed "changed" after the save, so every later `saveChanges()` ran the hook and
the UPDATE again.

## v1.52.0 — `search()` counts everywhere, and finds words by how they begin

**`search()` is part of the query everywhere.** `count()`, `exists()`, the aggregates, `groupBy()`, `join()`,
`executeUpdate()` and `executeDelete()` left the search out and took every row that `where()` left, on all three engines:
`ctx.Doc.search({...}).executeDelete()` deleted rows that did not match. If your app chains any of these after `search()`,
it now gets the rows it asked for. Every engine writes its whole WHERE in one place (`QueryLanguage/filterSql.js`).

- MySQL: `where(...)` with `search(...)` bound its values in the wrong order and found nothing.
- SQLite: `where(...).and(...)` with `search(...)` bound them in the wrong order too.
- PostgreSQL: a search that was tried again after a lost connection added its values a second time.
- A search can be a subquery: it says which rows, and brings no `__rank`.

**`search({ in, query, prefix: true })`** finds words by how they begin, for a search box: "sec rev" finds "Security
review". It is the same on every engine, and what somebody types is only words, never an operator. On PostgreSQL the index
must be made with `config: 'simple'`. `config` can also be given to `search()`, for an index that is not in the database's
own language.

## v1.51.0 — a new row that points at a new parent gets its key

**Fixed: the foreign key was saved as NULL, without an error,** when a new row was given its parent as an object:

| `child` is new and… | Before | Now |
|---|---|---|
| `child.parent_id = new Parent()` | parent saved, `parent_id` NULL | |
| `child.Parent = new Parent()` | parent not saved after `add()`, `parent_id` NULL | |
| the same, and the parent is added too | `parent_id` NULL; with `child.parent_id` and `add()` the parent was saved twice | one parent, and its key |
| `child.parent_id = savedParent` after `add()` | `parent_id` NULL | the key |

It works on `add()`, `.new()` and `bulkCreate()`, alone and in a batch, on SQLite, PostgreSQL and MySQL. Afterwards the parent object
has its new key, and `child.parent_id` reads it.

- **A new parent is saved as if you had added it**, with its own new parents, whatever the order you added the rows in. Rows that share
  one parent object share one row. In a batch, the rows of one table keep the order they were added in.
- **`insert()` still never saves a parent.** It takes the key of a saved one, also of a plain row that `insert()` gave. For a new parent
  it now throws "is an unsaved Parent; save it first or pass its key", where a parent that was never added was stored as NULL.
- An object with a key that nobody added is looked up first: a row that is there is linked, not saved again.
- A parent and a child that name each other (`parent.Child = [child]`, `child.Parent = parent`) can both be added. It failed on a duplicate key.

**Now an error, where NULL was stored:** new rows that need each other's keys in a circle, a Promise (a forgotten `await`), an array or a date
in place of a parent, and a parent that has no key after it is saved.

## v1.50.0 — `db.set()` runs for nullable columns of a new row

**Fixed: a nullable column's setter was skipped on insert.** It ran only for `notNullable()` columns, while an update ran
it for both. A nullable integer with a true/false setter kept `false`: PostgreSQL refused the row ("must be an integer,
got: false"), and SQLite and MySQL hid it by storing 0. An array for a nullable column with a `JSON.stringify` setter was
left out of the INSERT, and the row was saved with NULL, without an error.

A setter now runs once for each value, on `add()`, `.new()`, `insert()`, `bulkCreate()`, a batch, and the children and
parents saved with a row:
- a value that is given, `null` included, goes through it, as in an update;
- a missing value takes the declared default first, and the setter gets that;
- with no default, a nullable column nobody wrote stays NULL and its setter is not called. A required column's setter is
  still called, and may supply the value (`v => v || Date.now()`).

**Also fixed, in the same place:**
- A required column's setter ran twice for a `.new()` row and for `insert()`, and again when a failed batch was written row by
  row or a failed save was tried again. A setter that gives another result the second time stored that one.
- For a column with a setter and a getter, a `.new()` row was inserted with what the getter made of the value. On PostgreSQL
  an integer column with a true/false pair refused every such row. What the setter gave is written now.
- For the same columns, a `.new()` row ignored the declared default when the getter had an answer for an unset field
  (`v === 1` gives false), so `default(1)` stored 0.
- A primary key given on an `add()`ed instance goes through its setter, as it already did with `.new()` and `insert()`.

**Check when upgrading:** nullable columns with a `db.set()` whose rows come from `add(new Model())`. They now store what
the setter gives. `upsert()`, `executeUpdate()` and `bulkUpdate()` are unchanged: they write values as given, without `db.set()`.

## v1.49.0 — an open transaction belongs to the code that opened it

**Fixed, PostgreSQL and MySQL.** Contexts with the same settings share one engine, and while a save or a transaction was
open it sent every statement down that transaction, whoever asked. With two requests at once:
- a read failed with "current transaction is aborted" because another request's save had failed (PostgreSQL);
- a read returned rows that were then rolled back;
- a `ctx.query()` write was undone by somebody else's rollback.

A statement now runs in the open transaction only when it was called from inside it: from the function given to
`transaction()`, from a hook of the save, or by the context that called `beginTransaction()`. Any other statement takes a
connection of its own from the pool. Contexts used inside `transaction(fn)` join it as before.

**Changed:**
- After `a.beginTransaction()`, what another context `b` reads is no longer in that transaction, so it does not see `a`'s
  uncommitted rows. Use `a.transaction(fn)` to have both in one.
- `ctx.connectionInTransaction` is true when a statement of this context, sent now, would run in an open transaction. It
  is false beside another request's.

SQLite is unchanged: contexts of one class share its one connection. A context instance shared by several requests is
still one unit of work: what they do through it while its own `transaction()` is open is part of that transaction.

## v1.48.0 — first() and last() keep the query's order

**Fixed:**
- **`orderByDescending(...).first()` returned the oldest row.** `first()` only looked for `orderBy()` and put the primary key
  in place of any other sort, so "the newest one" was the first one ever added. It now keeps `orderByDescending()`, `thenBy()`
  and a `search()`'s best match first; only a query with no order is sorted by primary key.
- **`last()` ignored the order it was given.** `orderBy('created_at').last()` returned the first row. It now returns the last
  row of that order, `thenBy()` included. With no order it is still the highest primary key. After `search()` it needs an `orderBy()`.
- **`orderByDescending('x => [x.a, x.b]')` sorted only the last column downwards**; every column now goes down.
- PostgreSQL and MySQL: `thenBy()` without an `orderBy()` was ignored. It now sorts, as on SQLite.
- **`schema.createDatabase()` on PostgreSQL created nothing.** It always spoke MySQL, so it waited 10 seconds for that connection
  to time out and logged an error. `masterrecord ensure-database` had the same fault.

**New:**
- `ctx.database.explain(() => reads)` gives the plan of every read the function sends, so a test can prove that an index is used.
- `ctx.database.analyze(table)` refreshes the planner's statistics after a large load.
- `ctx.database.pragma(name, value)` reads or sets a SQLite pragma.

## v1.47.0 — previews and lengths of text columns; many rows updated at once

**New: `pick()` on one table.** The columns of each row as plain objects, not tracked, under the names you give, like
`pick()` after a join: `ctx.Card.where(...).orderBy(...).take(50).pick('c => c.id', { name: 'c => c.title' }).toList()`.
It ends in `toList()`, `single()` or `first()`.

**New: the first characters, or the length, of a text column**, worked out by the database, so a list can show a preview
without loading whole texts. In `pick()`, on one table and after a join:
`{ preview: 'c => c.story.slice(0, 300)', size: 'c => c.story.length' }`. Positions are whole numbers written in the lambda;
the database counts characters where JavaScript counts UTF-16 units, so an emoji is one. NULL stays null.

**Faster: `bulkUpdate()` sends one UPDATE for 500 rows**, each row with its own values, where it sent one per row. Rows
next to each other that set the same columns go together. What it does is unchanged: one transaction, a missing row throws
and nothing is changed, the last wins when a row is given twice. New: `{ missing: 'skip' }` leaves missing rows out.

**Fixed:**
- **`take(0)` read every row**, so `take(max - rows.length)` returned everything once the list was full. It now reads none.
- **PostgreSQL: a subquery in a process's first query threw** "Cannot read properties of null (reading 'buildQuery')". So
  did a join.
- `.length` or `.slice()` after a column in `select()`, `groupBy()`, `pick()` and a join's keys and order was ignored and
  the whole column came back. It now throws, or works in `pick()`.
- `orderBy()`, `take()`, `skip()`, `select()` or `distinct()` written before `join()` was ignored. It now throws: put it after.
- **`bulkUpdate()` inside `transaction(fn)` of the same context threw** "a transaction is already open". It now runs in it, and
  a refused call undoes only its own work.
- A subquery used a second time says that it was already used.
- `pick()` runs a column's `transform`, as other reads do.

## v1.46.0 — conditions nest to any depth; misread conditions fixed

**New: groups inside groups, as deep as you like**: `a || (b && (c || !(d && e)))`, in `where()`, `and()`, joins,
subqueries, `executeUpdate()` and `executeDelete()`, the same on SQLite, MySQL and PostgreSQL. Before, a third level threw
"nests groups too deeply", and only when the query ran.

**Fixed, all silent before.** Check your conditions for these shapes when you upgrade:
- **`!(a == 1)` ignored the `!`** and matched the rows where a IS 1. It is now `NOT (a = 1)`. `!(a || b)` and `!(a && b)`
  work too, and `!!a` means `a`.
- **`a && b || c` was read as `a && (b || c)`.** Precedence is now JavaScript's: `(a && b) || c`. This can match more rows
  than before. Parentheses you wrote keep their meaning.
- **A condition that could not be read was left out**, so `x => x.a == 1 && other` matched every row where a is 1, also
  in `executeDelete()`. It now throws "cannot read the condition", as does an empty side of `&&` or `||`, and `!x.a == 1`,
  which in JavaScript compares `!x.a`. `x => true` matches every row and `x => false` none (it matched every row).
- **`!x.team || x.team.any($$)`** gave the `.any()` to the first condition on that column. Each `.any()` and `.like()`
  now belongs to the condition it is written in.
- A quoted value such as `'R && D'` or `'a || b'` is compared as written; its operator was turned into a word.

As in SQL, a comparison with a null column is neither true nor false: `!(u.age == 1)` leaves out rows whose age is null,
like `u.age != 1`.

## v1.45.0 — contexts on one connection share its transaction; the database's clock

**Fixed: a write of one context inside another context's `transaction(fn)` hung forever.**
- **Before:** contexts made from the same settings share one connection and one queue for writes. In
  `a.transaction(async () => { await b.Audit.insert(row) })`, `b` waited for `a`'s transaction to end and `a` waited for
  `b`. No error, no timeout. Reads and `ctx.query()` did not wait, so raw SQL was the only way to write there.
- **Now:** work that `fn` does through another context on the same connection joins the transaction: `insert`,
  `upsert`, `saveChanges`, `executeUpdate`, `executeDelete`, `bulkDelete`. It commits or rolls back with it, and a
  joined write that fails is undone alone.
- **Nested transactions:** `b.transaction(fn)` or `b.beginTransaction()` in there becomes a savepoint: its rollback undoes
  only its own work. Asking for another `isolation` than the surrounding transaction has throws.
- **Who joins:** only code called from `fn` (it follows the async calls). Another request using the same connection waits
  for the transaction to end, as before.
- **Not awaited:** a write that `fn` starts without awaiting also joins when the transaction is still open, and the commit
  waits for it. Before, it ran after the commit. Start work that must outlive a rollback after the transaction.
- `beginTransaction()` without a function has no code to follow, so writes of other contexts between it and `commit()`
  still wait. Use `transaction(fn)`.

**New: `ctx.database.now()`**, the database server's clock in milliseconds, for leases and due times that hosts with
different clocks share. It is the time of the call, also inside a transaction.

## v1.44.0 — a required text column that may be empty; lambdas in aggregates

**New: `notNullable({ allowEmpty: true })`** (.NET's `[Required(AllowEmptyStrings = true)]`; EF Core itself never refuses a blank string on save).
- **Before:** a `notNullable()` string column refused `''` and a string of spaces on `insert()`, `add()` +
  `saveChanges()` and tracked updates ("column body is a required Field"), with no way to say that an empty text is a
  real value. `upsert()` and `executeUpdate()` accepted it.
- **Now:** a string or text column declared `db.text().notNullable({ allowEmpty: true })` accepts a blank string on
  every write path and stores it as written. `null` and `undefined` are still refused. Columns without the option
  behave as before, and it has no effect on other column types.
- **No migration:** the column is NOT NULL either way. The option is left out of the model snapshot, so adding or
  removing it is not a schema change.
- Any other option, or a value that is not a boolean, throws when the model is read.

**New: `sum`, `avg`, `min`, `max`, `countDistinct` and `sumLength` take a lambda**, `countDistinct(e => e.job_id)`, like
every other query method. Before, they took only the column's name and threw "requires a column name". A lambda that does
anything but name one column throws.

## v1.43.0 — catalog reads, partial indexes, delete guards, string length, table locks, fault injection

Each is declarative: none of these APIs accepts SQL text.

**New: `schema.rebuildFullTextIndex({ tableName, columns?, ftsTableName?, config? })`.**
- **Before:** an FTS5 index made by `createFullTextIndex` on a SQLite table that already held rows found only rows
  written afterwards (its external-content triggers see new writes only), and nothing but raw SQL could fill it.
- **Now:** SQLite runs FTS5 `'rebuild'` on `<tableName>_fts` (or `ftsTableName`); PostgreSQL recomputes the tsvector
  column of every row from `columns` (required there) and `config` (`'english'`), as `createFullTextIndex` does at
  creation; MySQL is a documented no-op (a FULLTEXT index covers existing rows and InnoDB maintains it). Idempotent.
- **Repro:** create a table, insert a row, `createFullTextIndex`, insert another row, `search()`: SQLite found only
  the second row.

**New: `database.listRelations()`, `listViews()`, `relationKind(name)`, `listRoutines()`, `listTypes()`.**
- `listRelations()` → `[{ name, kind }]`, kind `'table'`, `'view'`, `'materialized view'` or `'foreign table'`
  (the last two PostgreSQL); `listViews()` the view names (materialized views included); `relationKind(name)` one name's
  kind or `null`. `listRoutines()` → `[{ name, kind: 'function' | 'procedure' | 'aggregate' | 'window' }]` (PostgreSQL
  without extension members, MySQL's functions and procedures, `[]` on SQLite); `listTypes()` → PostgreSQL enums,
  domains and ranges (`[]` elsewhere).
- **Changed: `tableExists` answers base tables only** (the engines' own check, used by `database.tableExists` and the
  schema operations). Before, on PostgreSQL and MySQL a view of that name counted as a table; on SQLite it never did.
  `createTable` with the name of an existing view now fails instead of skipping the table.

**Changed: `database.listIndexes()` lists an inline UNIQUE on SQLite, and says more about every index.**
- **Before:** SQLite left out the index a column's `.unique()` makes (`sqlite_autoindex_<table>_<n>`), while PostgreSQL
  (`<table>_<column>_key`) and MySQL listed theirs, so an app could not confirm that uniqueness on SQLite.
- **Now** each row is `{ name, table, unique, columns, keys, partial, predicate, valid, ready, origin }`:
  `keys` `[{ column, order: 'asc' | 'desc', collation, prefixLength }]` (column `null` for an expression; collation
  `null` when the key uses the column's own; prefixLength MySQL's `KEY (col(10))`); `partial` and `predicate` (the
  engine's normalized text, read-only); `valid`/`ready` (PostgreSQL `indisvalid`/`indisready`, true elsewhere); `origin`
  `'constraint'` for an index a UNIQUE constraint made (SQLite and PostgreSQL), else `'index'` (MySQL does not tell them
  apart). The names differ per engine: find an inline UNIQUE by table and columns.
- **Callers:** a SQLite list now has one more row per inline UNIQUE. `schema.dropColumn` on SQLite drops only
  `origin: 'index'` indexes before the column (SQLite cannot drop a constraint's index).

**Changed: `database.getColumns()` reports `primaryKey`, `default`, `rawDefault` and `maxLength`.**
- `default` is the default as text: a literal's value without quotes, casts or wrapping parentheses (`'draft'`,
  `'0'`), an expression as the engine writes it, `null` for none or NULL; `rawDefault` the engine's own text;
  `maxLength` the length of a VARCHAR/CHAR column, else `null` (SQLite stores strings as TEXT: `null`). The existing
  `name`, `type` and `nullable` are unchanged.

**New: a declarative `where` on `createIndex` / `createCompositeIndex` (partial indexes).**
- `where: { column: 'idempotency_key', isNull: false }` and the rest of `createGuard`'s condition language over the
  indexed row (`equals`, `notEquals`, `isNull`, `all`, `any`, `not`; no `exists`): compiled and quoted by masterrecord
  on SQLite and PostgreSQL; MySQL has no partial indexes and throws, as it did. A string `where` is still passed on as
  before (deprecated: it is SQL text).
- `createCompositeIndex` columns may be `{ column, order: 'asc' | 'desc', collation }` (collation an identifier,
  SQLite and PostgreSQL; MySQL takes `order` and throws on `collation`), so a test can build the index it expects
  `listIndexes` to report.

**New: `createGuard({ on: ['delete'] })`.** A guard refuses deletes, reading the old row (`OLD` in SQL); one guard may
name insert, update and delete, each reading its own row (PostgreSQL picks by `TG_OP` and returns `OLD` for a delete).
SQLite and MySQL make a `<name>_delete` trigger; `dropGuard` drops it too.

**New: `db.string(n)`.** VARCHAR(n) on PostgreSQL and MySQL (n a whole number 1..65535); `db.string()` stays
VARCHAR(255); SQLite stores TEXT for both and enforces no length. A changed length in a model is a column change for
the migration generator (`typeSize`), which alters the column.

**Fix: `insert()` / `add()` of an entity without a primary key on PostgreSQL.**
- **Before:** `column "undefined" does not exist` (the INSERT asked to RETURN the missing key); `add()` +
  `saveChanges()` threw reading `.auto` of the missing key on every engine.
- **Now:** the INSERT has no RETURNING and `insert()` answers the values written.

**New: `database.lockTable(tables, { mode })`** inside a transaction. PostgreSQL `LOCK TABLE … IN <MODE> MODE`, modes
`'access share'` … `'access exclusive'` (the default, as LOCK TABLE's); SQLite takes the database write lock now (a
write that changes nothing), so every other writer waits until the transaction ends; MySQL throws (LOCK TABLES would
commit the transaction: use `advisoryLock` or `forUpdate()`). Outside a transaction it throws; a missing table throws.

**New: `ctx.connectionInTransaction`.** True while the connection the context uses has a transaction open, whoever
opened it. PostgreSQL and MySQL contexts built from the same settings share one engine: a statement of context B runs
in the transaction context A began, while `B.inTransaction` (this context's own transaction) is false.

**New: `ctx.injectFault({ op, table?, column?, when?, error?, times? })` and `ctx.clearFaults()` for tests.** The next
matching statement fails, `before` it runs or `after` (a lost acknowledgement), without replacing `_execute` or other
internals. `op`: `select`, `insert`, `update`, `delete`, `createTable`, `alterTable`, `addColumn`, `dropColumn`,
`dropTable`, `createIndex`, `dropIndex`, `ddl`, `write`, `any`. Returns `{ hits, remaining, remove() }`. Faults belong
to the connection; transaction control is never failed.

**Tests:** new `test/integration/introspection-locks.test.js` (31 cases: every API above on SQLite, PostgreSQL 16 and
MySQL 8.4, plus statement classification). The full suite passes on all three engines.

## v1.42.0 — row guards; transaction isolation and SQLite's write lock; binary values; closing a SQLite file

**New: `createGuard()` / `dropGuard()` refuse writes declaratively (row guards).**
- **Example:** `await this.createGuard({ tableName: 'Workspace', name: 'vf_deleted_org_guard', on: ['insert', 'update'],
  refuseWhen: { all: [{ exists: { tableName: 'DeletedOrganization', match: { organization_id: 'organization_id' } } },
  { column: 'status', notEquals: 'deleted' }] }, message: 'Organization deleted' })`.
- **Conditions** on the new row: `true` (always), `{ column, equals | notEquals | isNull }`,
  `{ exists | notExists: { tableName, match: { theirColumn: 'newRowColumn' } } }`, `all`, `any`, `not`. Values are
  strings, finite numbers or booleans; SQL rules apply (a NULL column matches neither `equals` nor `notEquals`).
  `on` takes `insert` and `update` (both by default).
- **No SQL text** is accepted: table, guard and column names must be identifiers, values and the message are literals
  masterrecord quotes (MySQL backslashes too). The message is at most 128 characters (MySQL's limit) without control
  characters.
- **What it makes:** SQLite triggers `<name>_insert` / `<name>_update` (`RAISE(ABORT, message)`); MySQL the same two
  triggers with `SIGNAL SQLSTATE '45000'`, sent over the text protocol (MySQL refuses trigger DDL as a prepared
  statement); PostgreSQL a plpgsql function `<name>()` and a trigger `<name>` (`RAISE EXCEPTION USING MESSAGE`).
- **The refused write** fails with an error whose message is the guard's message, through `insert()`, `add()` +
  `saveChanges()`, `executeUpdate()` and tracked updates: SQLite `SQLITE_CONSTRAINT_TRIGGER`, MySQL errno 1644,
  PostgreSQL `P0001`.
- **Idempotent:** `createGuard` drops the guard's triggers first (a changed `on` leaves nothing behind) and refuses a
  table that does not exist; `dropGuard` is a no-op when there is nothing to drop. Both work from a script or test
  (`new (class extends masterrecord.schema {})(Ctx)`), like the other schema operations.
- **Why:** apps wrote triggers by hand (`CREATE TRIGGER … RAISE(ABORT …)`, plpgsql functions) to fence writes and to
  make writes fail in tests.

**New: `ctx.transaction(fn, { isolation, lock })` and `beginTransaction({ isolation, lock })`.**
- **Before:** the second argument was ignored.
- **isolation** `'read committed' | 'repeatable read' | 'serializable'`: PostgreSQL `BEGIN ISOLATION LEVEL …`; MySQL
  `SET TRANSACTION ISOLATION LEVEL …` on the transaction's own connection, for that transaction only; SQLite accepts it
  (a SQLite transaction is always serializable).
- **lock** `'deferred' | 'immediate' | 'exclusive'` (SQLite): `BEGIN`, `BEGIN IMMEDIATE` (the write lock now, so a
  second writer waits at the start, never halfway through), `BEGIN EXCLUSIVE`. PostgreSQL and MySQL have no database
  write lock and throw.
- **Unknown keys and values throw** before anything starts. A PostgreSQL client or MySQL connection whose BEGIN fails
  is released instead of being kept as the transaction's connection.

**Fix: binary values in `insert()`, `add()` and `where()`.**
- **Before:** `insert()` and `add()` + `saveChanges()` threw "contains an Object, expected a scalar value" for a Buffer
  in a `binary()` column (only `upsert()` stored it); past that check the engines dropped the value and wrote NULL.
  A `Uint8Array` was refused as a `$$` value.
- **Now:** a `Buffer` or `Uint8Array` (any typed-array view, wrapped without copying) is written as bytes on every
  engine, by `insert()`, `add()` + `saveChanges()`, tracked updates and `executeUpdate()`; it is a `$$` value in
  `where()`, so a compare-and-set (`where('f => f.path == $$ && f.bytes == $$', p, before).executeUpdate({ bytes })`)
  works; reads give back a Buffer. A plain object is still refused, and bytes are still refused for a non-binary column.

**New: `.byteSlice(field, { start, length })`** — the size in bytes and a slice of a binary column for the first row the
query selects (`orderBy` respected), without reading the whole value: `{ size, bytes }` or `null` for no row
(SQLite `LENGTH`/`SUBSTR` over `CAST(col AS BLOB)`, PostgreSQL `OCTET_LENGTH`/`SUBSTRING`, MySQL `LENGTH`/`SUBSTRING`).

**Fix: a SQLite file deleted and created again at the same path.**
- **Before:** a pooled SQLite connection stays open after its last context closes (`MR_POOL_IDLE_MS`, 60 s). After the
  file was deleted, a new context on the same path reused it and its first write failed with "attempt to write a
  readonly database" until the reaper closed it.
- **Now:** a pooled SQLite connection is reused only while its path names the same file (device and inode); otherwise
  a new one is opened, and the old one still serves the contexts holding it and is closed when the last of them closes.
  `close()` closes the connection at once when its file is gone.
- **New:** `await context.closeDatabase(file)` closes a file's pooled connection now (true when one was closed); it
  throws while a context is still open on the file.

**Fix: an inline connection needs no environment name.** `this.env({ type: 'sqlite', connection })` threw "No
environment specified" unless `master` or `NODE_ENV` was set, though the name only picks `env.<name>.json`. Now only
the env-file lookup needs it.

**Tests:** new `test/integration/row-guards.test.js`, `transaction-options.test.js` (behaviour, not a setting: a
second connection commits while the transaction is open, and only READ COMMITTED sees the row; MySQL SERIALIZABLE
blocks the writer), `binary-values.test.js`, `test/sqlite-delete-recreate.test.js` and
`test/env-inline-no-environment.test.js`. Each new case fails on 1.41.0. The full suite passes on SQLite,
PostgreSQL 16 and MySQL 8.4.

## v1.41.0 — dropNotNull(); schema operations from scripts; plain rows from select()

**New: `await this.dropNotNull({ tableName, name })` makes columns optional in place.**
- **Example:** `await this.dropNotNull({ tableName: 'OidcClient', name: ['client_secret_hash', 'client_secret_salt'] })`.
  `name` takes one column or a list (`names` works too).
- **Only NOT NULL changes.** Type, default, charset/collation, comment, generated expression and data stay, and so do the
  other columns, indexes, triggers, foreign keys and child rows. The column need not be on any model: the live table is
  read, never the model.
- **Re-runnable:** a column that is already nullable or missing (or a missing table) is skipped. Returns
  `{ tableName, changed, skipped: [{ name, reason }], method }`. A primary-key column is refused.
- **PostgreSQL:** `ALTER COLUMN … DROP NOT NULL`, one statement for all the columns.
- **MySQL:** `MODIFY COLUMN` with the column's exact definition from `SHOW CREATE TABLE`, `NOT NULL` → `NULL`. The
  information_schema row is compared before and after; on any other difference the original is restored and it throws.
- **SQLite:** native `ALTER TABLE … ALTER COLUMN … DROP NOT NULL` on SQLite 3.53+ (better-sqlite3 13 ships 3.53.4).
  Older SQLite libraries use the documented `writable_schema` edit: the CREATE text loses its NOT NULL
  clause, `schema_version` is bumped and `integrity_check` runs, all in one savepoint, so it also works inside the
  migration's transaction. No table rebuild, so no `ON DELETE CASCADE` child can be emptied, and no undeclared column is
  lost. An unrecognised definition is refused.
- **Why:** apps relaxed legacy columns with raw SQL (`ALTER COLUMN … DROP NOT NULL`, hand-edited `sqlite_schema`)
  because `alterColumn` restates the column from the model: it changes the type on PostgreSQL and rebuilds the table
  from the model on SQLite, dropping undeclared columns.

**Fix: schema operations used outside the migration runner work or throw.**
- **Before:** `class M extends masterrecord.schema {}; const m = new M(Ctx); await m.init({}); await m.dropColumn({…})`
  logged "Must call the addTable function." and did nothing; `alterColumn` likewise. They only ran when `init()` got
  the runner's table object, which they never used.
- **Now:** `dropColumn` and `alterColumn` run with `init({})` or no `init()` at all. Every schema operation
  (`dropNotNull`, `createIndex`, `dropIndex`, `createCompositeIndex`, `dropCompositeIndex`, `renameColumn`,
  `renameTable`, `createTable`, `dropTable`, full-text indexes, `seed`, `bulkSeed`) waits for the connection and throws
  "no database dialect is active" when the context has no database. `alterColumn(undefined)` and `createIndex` /
  `createCompositeIndex` without a `tableName` throw instead of returning quietly. `dropIndex` and
  `dropCompositeIndex` drop by `indexName` and need `tableName` only on MySQL (whose `DROP INDEX … ON` names the
  table) or for `indexName: true`; existing `down()` steps that pass only the name keep working.

**Faster: `select()` under `asNoTracking()`, and `toObjectList()`, return plain rows without building entities.**
- **Before:** every row became a tracked-entity object (accessors, navigation getters, methods) even under
  `asNoTracking()`: 20,000 ids took ~50–97 ms against ~3 ms for `groupBy().aggregate()`.
- **Now:** the driver rows are mapped straight to plain objects with the same values as before: the column's
  `fromDatabase` transform or the built-in boolean conversion, then its `get()`. On SQLite, 20,000 rows: `select(id)`
  52 → 1.3–1.6 ms, `select(id).toObjectList()` 64 → 1.9 ms, `toObjectList()` of three columns 80 → 3.3 ms (groupBy: 2.6 ms).
  `pluck()` gets the same speed.
- **Where it applies:** `asNoTracking().select(...).toList()` (also under `setQueryTrackingBehavior('no-track')`), and
  every `toObjectList()`. A query with `include()` or split-query includes, or on a TPH hierarchy, still builds entities
  (and `toObjectList()` converts them, as before). Tracked queries are unchanged.
- **What differs:** projection rows under `asNoTracking()` are plain objects: no `save()`/`toObject()`/`reload()` and
  no navigation getters (`await row.Team` was a lazy load; it is now undefined). Their keys, values, `Object.keys`,
  spread and `JSON.stringify` are unchanged. `toObjectList()` no longer copies lifecycle-hook functions
  (`beforeSave`, …) into its objects, and no longer starts a background lazy load per row and navigation that it then
  discarded.

**Tests:** new `test/integration/drop-not-null.test.js`, `schema-outside-runner.test.js` and `plain-rows.test.js`
(including a 20,000-row timing check against the groupBy path). The full suite passes on SQLite, PostgreSQL 16 and
MySQL 8.4: 740 of 740, none skipped.

## v1.40.0 — insert(): one row without the change tracker

**New: `await ctx.T.insert(row)` writes one row now, without the change tracker.**
- **Example:** `const row = await ctx.AuditEvent.insert({ actor_id: 7, action: 'login' }); row.id`.
- **Untracked:** nothing is added to the tracker and `saveChanges()` is not called. Other pending changes on the context
  stay pending and unsaved, and a bad pending row elsewhere cannot fail this write. Before, `add()` + `saveChanges()`
  flushed everything pending on the context with it.
- **Same preparation as `add()`:** field validators and `.set()`, `beforeSave`/`afterSave` hooks, declared defaults,
  `created_at`/`updated_at`, required-field checks, type checks and coercion, transformers, the TPH discriminator. The row
  goes through the engine's own single-row INSERT.
- **Returns:** the row as stored, read back by its key: a plain object of the model's columns with the new id. It also
  has the foreign-key columns, which `toObjectList()` leaves out.
- **Keys:** a column, or a belongsTo foreign-key column (`team_id`). Anything else is refused with
  "'x' is not a column of T", before anything is written.
- **Transactions:** inside `ctx.transaction()` it joins the open transaction under a savepoint. A failed insert that
  the caller catches does not abort the transaction on PostgreSQL. Outside a transaction it is one statement.
- **Errors:** database errors (unique violation, NOT NULL) are thrown as the driver raised them, with its `code`.
- **Arrays:** `insert([a, b])` inserts in order and returns the rows, all or nothing.

**Tests:** new `test/integration/untracked-insert.test.js`. The full suite passes on SQLite, PostgreSQL 16 and MySQL 8.4:
721 of 721, none skipped.

## v1.39.0 — sumLength()

**New: `sumLength(field)`, the total length of a text column in characters.**
- **Example:** `await ctx.Artifact.where('a => a.organization_id == $$', id).sumLength('body')`.
- **On each engine:** `SUM(LENGTH(col))` on SQLite, and `SUM(CHAR_LENGTH(col))` on PostgreSQL and MySQL. So 'é' counts as 1
  and '日本' as 2 everywhere.
- **Edge cases:** NULL counts as nothing, and no rows gives 0.
- **Why:** an admin figure ("characters stored") needed it without reading every body into the app.

**Tests:** new `test/integration/sum-length.test.js`.

## v1.38.0 — index columns; dropColumn under an index; like/any in grouped ORs; any([])

**New: `ctx.database.listIndexes()` returns each index's columns.**
- **The shape:** `[{ name, table, unique, columns }]`, with the columns in index order, on SQLite, MySQL and PostgreSQL.

**Fix: `dropColumn` on SQLite drops a column that a hand-made index covers.**
- **Before:** SQLite refused with "error in index … after drop column".
- **Now:** the indexes that cover the column are dropped first, as PostgreSQL does on its own.

**Fix: function calls in a condition are read by matching parentheses.**
- **`.like()` lost its value:** in `x.status == $$ && (x.k.like($$) || x.k.like($$))`, the first call took the group's closing
  parenthesis as part of its argument. It produced `LIKE '?)'` and failed with "Too many parameter values".
- **`.any()` failed in a grouped OR:** `x.a.any($$) && (x.b.any($$) || x.c.any($$))` failed with "Cannot read properties of
  undefined (reading 'negate')".
- **Checked against the Bookbag apps:** 1.37 and 1.38 read all 1,816 string conditions identically.

**Fix: `.any([])` matches no row, and `!x.any([])` matches every row.**
- **Before:** it threw "Cannot create IN clause with empty array", so every caller had to guard it.
- **Still an error:** an empty list anywhere except `.any()`.

**Tests:** new `test/integration/index-like-empty.test.js`. Each case fails on 1.37.0. The full suite passes on SQLite,
PostgreSQL 16 and MySQL 8.4: 694 of 694, none skipped.

## v1.37.0 — arithmetic in conditions; three silent query bugs fixed

**New: arithmetic in a condition.** `where('b => b.used + b.held + $$ <= b.limit_tokens', n)`.
- **What a side can be:** terms joined by `+ - *`. A term is a column of the query's own entity, `$$`, or a number.
- **A value on the left works too:** `'b => $$ > b.used'`.
- **Where it works:** `where`, `and`, `||` groups, `count()` and `executeUpdate()`. That makes a reservation such as
  "add n only while it fits" one conditional UPDATE.
- **Negation:** `!(…)` is `NOT (…)`.
- **What is refused:** division (integer division differs between SQLite, MySQL and PostgreSQL), parentheses inside a side,
  and other tables.
- **NULL:** as in SQL, a NULL term makes the comparison false.

**Fix: a condition masterrecord cannot read now throws.**
- **Before:** the condition pattern was not anchored, so `b.a + b.b + ? <= b.c` was read as `b.a IS NOT NULL`. That
  silently dropped a filter, and a dropped filter can return rows that should be excluded.
- **Now:** it throws "cannot read the condition", as does a computed column such as `r[field] == 1`.
- **Checked against the Bookbag apps:** all 1,751 string conditions were run through the new reader. None of them throws,
  apart from fixtures in a scanner whose job is to catch `r[field]`.

**Fix: two `.any()` in one `||` group.**
- **The bug:** `t.a.any($$) || t.b.any($$)` failed with "Unsupported SQL operator: 'any'" when the first list held more than
  about 10 values, or when either side was a subquery. After replacing a call, the function scan carried on from the old
  position and jumped past the next call.

**Fix: a lone `(a && b)` group** in `where`/`and` is now two AND conditions. It used to be refused as "nests groups too
deeply".

**Fix: an id set by hand before `add()` is kept on PostgreSQL.**
- **The bug:** PostgreSQL dropped any auto-increment column from the INSERT. A row given id 41 got the next sequence value
  instead. SQLite and MySQL already kept it.
- **The sequence:** after such an insert, PostgreSQL's sequence (serial or identity) is moved past the highest id, so the next
  row without an id does not collide.

**Tests:** new `test/integration/arith-ids.test.js`. The full suite passes on SQLite, PostgreSQL 16 and MySQL 8.4: 679 of 679,
none skipped.

## v1.36.0 — column comparisons, schema inspection, advisory locks, floats as doubles

**New: compare two columns of the same row.** For example `where('r => r.assigned_count < r.reviewers_needed')`. It works in
`where`, `and`, `||` groups, `count()` and `executeUpdate()`, so a claim such as "take a slot while one is free" is one
conditional UPDATE again.

**New: schema inspection on `ctx.database`.**
- `listTables()` and `tableExists(table)`.
- `getColumns(table)` returns `[{ name, type, nullable }]`.
- `listIndexes(table?)` returns `[{ name, table, unique }]`, without primary keys.
- All of them work the same on SQLite, MySQL and PostgreSQL.

**Fix: `float` columns are doubles.**
- **The bug:** PostgreSQL created them as `REAL` and MySQL as `FLOAT(24)`, both 4-byte types that keep about 7 digits, while
  JavaScript numbers are doubles.
- **Now:** new `float` columns are `DOUBLE PRECISION` on PostgreSQL and `DOUBLE` on MySQL. SQLite's REAL was already a double.
- **Repairing older databases:** `ctx.database.findNarrowFloatColumns()` lists the model's float columns that are still
  4-byte, and `ctx.database.widenFloatColumns()` widens them in place, one ALTER TABLE per table. On PostgreSQL it
  converts through text, so 0.1 stays 0.1. It is idempotent.

**New: `ctx.database.advisoryLock(name)`.** A named lock held until the transaction ends, for critical sections with no
row to lock yet.
- PostgreSQL: `pg_advisory_xact_lock`.
- MySQL: `GET_LOCK` on the transaction's connection, released at commit or rollback.
- SQLite: needs none, so it resolves at once.

**Fix: a failed MySQL connect leaked its pool.** When the first connection failed (unknown database, refused, bad
credentials), `MySQLAsyncClient.connect()` left the pool it had created open. Each failed connect or retry kept sockets
and timers alive, and a process could not exit. The pool is now ended before the error is thrown.

**Tests:**
- New `test/integration/schema-facade.test.js`, and a column-comparison case in `query-parity.test.js`.
- The integration test files now close their pools when they finish.
- **The full suite now runs on all three engines, including MySQL 8.4:** 664 tests, 664 pass, 0 skipped, on SQLite,
  PostgreSQL 16 and MySQL 8.4.13. This first MySQL run also found two problems, both fixed here:
  - the pool leak above;
  - MySQL float widening, which lost 0.1's exact value until it was routed through text.

## v1.35.1 — a || (b && c); x == null || !x.any($$)

1.35.0 was never published to npm, so 1.35.1 is the first release with the 1.35.0 features below.

**Fix: an AND group inside an OR group.** Before this, `a < $$ || (a == $$ && id < $$)`, the usual keyset cursor, was split in
the wrong places. It produced SQL such as `id < '?)'` and failed ("Too many parameter values", or a PostgreSQL syntax
error). Conditions are now split on `&&` and `||` only outside parentheses and quotes. One level of nesting works both
ways: `a && (b || c)` and `a || (b && c)`, including several AND groups in one OR group. A deeper nesting is refused
with a clear error rather than mis-parsed.

**Fix: `x == null || !x.any($$)`.** The `.any()` was applied to the earlier `x == null` term and lost its NOT, so the SQL
read `(x IN (…) or x is null)`. A call now claims the bare `x` it left behind.

- Unparenthesised mixing keeps its old meaning: `a && b || c` is still read as `a && (b || c)`. Write the parentheses.
- New cases in `test/integration/query-parity.test.js`. All integration tests pass on SQLite and PostgreSQL 16
  (99 pass). MySQL was not run for this release.

## v1.35.0 — ilike, conditional aggregates, FOR NO KEY UPDATE

**New: `x.ilike($$)`.** A case-insensitive LIKE, the same on every engine: `LOWER(x) LIKE LOWER(?) ESCAPE '\'`.

- `!x.like($$)` and `!x.ilike($$)` are now NOT LIKE.
- **Behaviour change:** `like()` and `ilike()` now use backslash as the escape character on every engine. PostgreSQL and
  MySQL already did; SQLite had no escape character before.
- **New `escapeLike(text)`** (also `masterrecord.escapeLike`). It escapes `%`, `_` and `\`, so user text matches literally:
  ``where('n => n.title.ilike($$)', `%${escapeLike(q)}%`)``.
- `like()` keeps each database's own case rule: case-sensitive on PostgreSQL, but case-insensitive for ASCII on SQLite
  and on MySQL's default collation. Use `ilike()` when case must not matter anywhere.

**New: conditional aggregates.** A third element `{ when: { column: value | [values] | null } }` in `groupBy().aggregate()`,
for example
`{ tokens: ['sum', 'r => r.value', { when: { metric: 'tokens' } }], errors: ['count', null, { when: { status: 'error' } }] }`.
It compiles to `SUM(CASE WHEN metric = ? THEN value END)` and `COUNT(CASE WHEN … THEN 1 END)`.

- It works with `countDistinct`, `min`/`max`/`avg`, `having` and `orderBy`.
- The values are parameters, placed correctly on every engine: before the WHERE values for `?`, and numbered after them on PostgreSQL.

**New: `forUpdate({ noKey: true })`.** This is PostgreSQL `FOR NO KEY UPDATE`, a lighter row lock that still lets other
transactions insert rows that reference the locked one. On MySQL it is `FOR UPDATE`.

- New `test/integration/like.test.js`, and new cases in `locks-distinct.test.js`. All integration tests pass on SQLite and
  PostgreSQL 16 (93 pass). MySQL was not run for this release.

## v1.34.0 — upsert, update operations, row locks, COUNT DISTINCT

**New: `upsert(rows, { on, update })`.** INSERT a row, or update the one already there when a unique key matches.
It is one statement per batch, with no tracker. It compiles to `ON CONFLICT … DO UPDATE` / `DO NOTHING` on SQLite and
PostgreSQL, and to `ON DUPLICATE KEY UPDATE` on MySQL.

```js
await db.Usage.upsert(rows, {
    on: ['project_id', 'window_start', 'metric'],           // a unique index or primary key
    update: { value: 'increment', peak: 'max', first_seen: 'min', note: 'ifNull' },
});
```

- `update` takes several forms:
  - omitted: every inserted column except those in `on` takes the new value;
  - `['a', 'b']`: only those columns do;
  - `{ a: 'increment' | 'decrement' | 'max' | 'min' | 'ifNull' | 'set' }`: the new value is combined with the stored one;
  - `{ a: { set: 0 } }`: the column gets a fixed value;
  - `` sql`…` ``: a raw expression;
  - `false`: the existing row is kept, so the insert happens only if the row is missing.
- One row or many. Large batches are split under each engine's parameter limit.
- `max` and `min` treat a stored NULL as "take the new value", and behave the same on every engine.

**New: update operations in `executeUpdate()`.** For example:
`{ views: { increment: 1 }, peak: { max: n }, first_seen: { min: t }, note: { ifNull: 'x' } }`.
Values are parameters. `increment` treats NULL as 0.

**New: `forUpdate({ skipLocked?, noWait? })`.** This is `SELECT … FOR UPDATE [SKIP LOCKED | NOWAIT]`, and holds the rows
until the transaction ends, so two workers can't take the same job. On PostgreSQL only the main table is locked, so
`include()` still works. On SQLite it is accepted and does nothing, because a write transaction already holds the
whole database.

**New: COUNT DISTINCT.** You can write `.countDistinct('user_ref')`, or use `['countDistinct', 'x => x.user_ref']` in
`groupBy().aggregate()`, including in `having`.

- New `test/integration/upsert.test.js` and `locks-distinct.test.js` cover these. They run on SQLite always and on
  MySQL/PostgreSQL with the environment variables. On PostgreSQL a second connection really holds a lock:
  `skipLocked` skips the row and `noWait` is refused. All pass on SQLite and PostgreSQL 16; MySQL was not run for
  this release.

## v1.33.0 — joins, IN/NOT IN subqueries

**New: `join()` and `leftJoin()`.** Join another dbset or query on a pair of columns, filter any table, and
pick columns from any table. Rows are plain objects (not tracked), with integer, bigint, float and decimal
columns as numbers and booleans as true/false on every engine.

```js
const rows = await ctx.Card.where('c => c.id == $$', id)
    .join(ctx.Board, 'c => c.board_id', 'b => b.id')
    .leftJoin(ctx.Room.where('r => r.archived == $$', false), 'b => b.room_id', 'r => r.id')
    .where('b => b.name != $$', 'Old')
    .pick('c => c.id', 'c => c.title', { room: 'r => r.name' })
    .orderBy('b => b.name').take(20)
    .toList();
```

- Each table is named by its lambda's parameter. A query passed to `join()`/`leftJoin()` keeps its own
  `where()`, which goes in that join's ON clause, so a LEFT JOIN still keeps rows with no match.
  `.where()`/`.and()` on the join filter the result (`.where('r => r.id == null')` finds rows with no match).
- `.pick(...)`, `.orderBy/.orderByDescending/.thenBy/.thenByDescending`, `.take/.skip`, `.toList()`,
  `.single()`/`.first()` and `.count()`. Global query filters apply to every table.
- Mistakes are named: an unknown table letter, a column that is not on that table, two picked columns
  with the same name, a joined query whose conditions use another letter.
- Not yet: `groupBy()` over a join, joins on more than one column pair.

**New: IN / NOT IN subqueries.** A query is accepted as the value of `.any($$)`:
`ctx.Card.where('c => c.board_id.any($$)', ctx.Board.where('b => b.room_id == $$', 1).select('b => b.id'))`
is `board_id IN (SELECT b.id FROM Board AS b WHERE b.room_id = ?)`. Its parameters join the outer query's in
order (renumbered on PostgreSQL), and its global query filters apply. It must select one column and run on
the same database.

**New: NOT IN.** `!c.status.any($$)` with a list or a query is `status NOT IN (…)`.

**Fix: the same column twice with `.any()`/`.like()`** (`c.board_id.any($$) && !c.board_id.any($$)`) gave both
values to the first condition ("Too many parameter values"); each call now takes its own.

- New `test/integration/joins.test.js` (11 cases) and `test/integration/subqueries.test.js` (8 cases), run on
  SQLite always and on MySQL/PostgreSQL with `MR_TEST_MYSQL_URL`/`MR_TEST_PG_URL`. All pass on SQLite and
  PostgreSQL 16; MySQL was not run for this release.
- `docs/METHODS_REFERENCE.md` lists them, and no longer says `groupBy()` and `thenInclude()` are unsupported.

## v1.32.5 — `||` works on PostgreSQL; a comma value is one value; `.and()` matches `.where()`

**Fix: on PostgreSQL every `||` was an AND, so an OR query returned the wrong rows with no error.**
`where('r => r.metric == $$ || r.metric == $$', 'a', 'c')` became `metric = $1 AND metric = $2` and
matched nothing; SQLite matched both. MySQL had the same fault in `.and()`. Apps on PostgreSQL went
around it with raw SQL (CodeBook `skillComposition.js`, OpenBook `agentConfigurationService.js`).

- PostgreSQL and MySQL now write each `||` group in parentheses joined by OR, in `.where()` and `.and()`,
  through one condition builder per engine, as SQLite does.
- `a && (b || c)` and `(a || b) && (c || d)` failed on every engine ("Too many parameter values"): the
  parser split `(b || c)` into `(b` and `c)`. It now strips the parentheses around an `&&` segment
  (and the lambda head) before splitting it on `||`. Note: `&&` still binds first when splitting, so
  write `a || (b && c)` as two queries; there is no nested grouping yet.
- New `test/integration/query-parity.test.js` runs the same queries on SQLite always and on MySQL and
  PostgreSQL when `MR_TEST_MYSQL_URL` / `MR_TEST_PG_URL` are set: `||` in `where()` and `and()`, with
  `count()`, parenthesised groups, `.any()` in `and()` listed/counted/grouped, a comma value, and null
  checks. On 1.32.4 against PostgreSQL 16, five of its tests fail; with this release all pass.

**Fix: any `$$` string containing a comma was split into an IN-list, even with `==`.**
`where('c => c.name == $$', 'Acme, Inc.')` became `name = ?, ?` and failed with "Too many parameter
values", or matched other rows. Apps worked around it with raw SQL for anything a person typed.

- A comma-separated string is read as a list only where it is the argument of `.any(…)` (and so of
  `.includes(…)`, which becomes `.any`). Everywhere else (`==`, `!=`, `.like`, …) the comma is part of
  the value. Arrays work as before.
- New `test/comma-value-not-split.test.js`: `==`, `!=`, `and()`, `count()`, a comma value beside other
  parameters in order, and `.any()` with a string and with an array. Six of its seven tests fail on 1.32.4.

**Fix: on SQLite, `.any()` inside `.and()` failed with "no such table: (?, ?)".** SQLite's `buildAnd`
wrote the IN list in quotes (`metric IN '(?, ?)'`), which SQLite reads as a table name, in `toList()`,
`count()` and `groupBy().aggregate()` alike. It also dropped `||` groups and bare-field null checks.
MySQL and PostgreSQL were right, so this broke only SQLite, where the apps' tests run.

- `.where()` and `.and()` on SQLite now share one condition builder, so a condition means the same in both.
- New `test/and-matches-where.test.js`: `.any()` in `and()` with `toList`, `count`, `groupBy().aggregate()`,
  a string list and a following parameter, plus `||` groups and `== null` / `!= null`. Seven of its eight
  tests fail on 1.32.4.

## v1.32.4 — a context is freed as soon as nothing uses it

**Fix: every context stayed in memory until the current job ended.** Each context registered
`new WeakRef(this)` for the cross-context dirty check. V8 holds a WeakRef's target strongly until
control returns to the event loop, so a chain of awaits that never did (synchronous SQLite, a worker
run driven in microtasks, a test) kept every context it created, closed or not, with all its dbsets.
For CodeBook's 311-table `KanbanContext` that was about 3 MB a context: its `agent-output-limits`
test ended with 289 MB on the heap after a full collection, and 58 MB with this fix.

- The registry now holds a WeakRef to a small entry that shares the context's dirty index and never
  points at the context. The cross-context warning reads that index, which holds every pending change.
- `attach()` now also takes the entity out of its old context's change set. Before, the old context's
  `saveChanges()` still flushed an entity that had moved to another context.
- New `test/context-memory-freed.test.js` builds 40 contexts in one job, closed and dropped, read and
  written, and checks each leaves under 100 KB behind (it was about 640 KB for its 120-table context).

## v1.32.3 — building a context is 7 times cheaper

**Fix: `dbset()` walked every registered entity each time it ran.** Registering an entity re-resolved
every foreign key and re-checked every many-to-many in the model, so building a context grew with the
square of its tables. CodeBook has 311 tables in one context and builds about 6 contexts a second while
idle: that was about 80% of its idle CPU, with nobody using it.

- `dbset()` now looks at the entity it was given, and foreign keys wait by parent name. A context with
  311 entities takes 6 ms to build, down from 43 ms. The model it ends up with is the same.
- A derived type (`dbset(Model, { extends })`) that declares `manyToMany()` now gets its join entity
  straight away. Before, that only happened if another `dbset()` followed it.
- New `test/context-build-cost.test.js` checks the same FK types come out in any registration order,
  and that the work grows linearly.

## v1.32.2 — re-reads return current data again

**Fix: since 1.32.0 a tracked re-read could answer with an old row.** 1.32.0 returned the
instance the context already tracked and didn't refresh it, so `UPDATE ... WHERE` through
`executeUpdate` followed by a read of that row, or a write from another context or process
followed by a read, answered with the values from the first read. Applications written against
1.31 rely on that read being current: CodeBook's run claims returned the lease as it was before
the update. **Don't use 1.32.0 or 1.32.1.**

- A tracked query returns the row as the database has it now, as a new object, as it did up to
  1.31. `a === b` for two reads of one row is no longer true.
- The memory fix from 1.32.0 stays: the read releases the clean copy of that row, so a long-lived
  context holds one clean copy per row, not one per read.
- An object read earlier keeps its values and still works: editing it tracks it again. An instance
  with pending changes stays tracked, and a re-read doesn't touch it.

## v1.32.1 — batched inserts keep add order on MySQL and Postgres

**Fix: `saveChanges()` could assign ids out of add order on MySQL and Postgres.** A
multi-row INSERT can only serve rows with the same column list, and since 1.3.1 `bulkInsert`
pooled every row of a column list into one statement. A batch of `{name,bio}`, `{name}`,
`{name,bio}` therefore got the ids 1, 3, 2, and `ORDER BY id` returned the rows in a
different order than they were added. SQLite, the single-insert path and the per-row fallback
all assign ids in add order, so the result depended on the engine. Each entity still received
its own row's id, and stored values were correct.

- Only consecutive rows with the same columns now share a statement, so ids ascend in add
  order. A batch whose rows all set the same columns is still one statement. One that
  alternates column lists takes one statement per run, up to one per row, inside the same
  transaction. Omitted columns still take their DB-level `DEFAULT`.
- New `test/bulk-insert-order.test.js` covers both engines without a server, because CI runs
  SQLite only.

**Tests: the live MySQL and Postgres suite passes again.** 8 of the 20 tests in
`test/integration/cross-engine.test.js` failed, and only on a live server. Apart from the
ordering bug above, the rest were test faults. Since 1.23.0 a new entity's prototype is
`Object.prototype`, so the suite's `Object.getPrototypeOf(e)._role = …` wrote to every object
in the process. That emptied the row being tested (`No columns to insert`), and the
inherited key then surfaced as a column on MySQL (`Unknown column 'ran.operator'`) for any
later test in the file. The suite now sets the entity's own slot. Its check that a batch does
not fall back to per-row inserts looked for a log message that no longer exists, so it could
never fail; it now matches, and the `.set()` batch test makes the same check.

## v1.32.0 — identity resolution: one tracked instance per row

**Memory fix for long-lived contexts.** A tracked query built a new entity for every row
and tracked it, even when the context already tracked that row. Nothing matched a row to
the instance already tracked, so a context kept alive for the whole process and re-reading
the same rows grew without limit: about 2 KB per row read. OpenBook's API ran out of heap
this way: a process-wide context polled a 200-row query every 30 s. Measured on one
context, 1,000 reads of 200 rows: 614 MB retained and 200,200 tracked entities before;
0.5 MB and 200 tracked entities now.

Tracked queries now do EF Core's identity resolution. When a row's entity type and primary
key (every column of a composite key) match an entity this context already tracks, the
query returns that instance instead of a new one. A long-lived context's memory is bounded
by the number of distinct rows it has loaded, not by how many times it reads them.

**Behaviour changes you may notice:**

- **The same instance comes back.** `findById`, `find`, `single`, `toList` and lazy or
  `include()` loading on one context return the same object for the same row
  (`a === b`).
- **A re-read does not refresh a tracked entity.** As in EF, database values do not
  overwrite the tracked instance: its pending changes are kept, and its unchanged columns
  keep the values from when it was first loaded, even if the row changed since. Before,
  each query returned a new copy with the current row. To see the current row, use
  `asNoTracking()`, `entry(e).getDatabaseValues()`, `reload()`, or a fresh context.
- **A re-read returns a deleted-but-unsaved entity** in its `delete` state, instead of a
  second clean copy.
- **`include()` reloads the navigation** on every row the query returns, including
  instances an earlier query loaded (with other filters, for example). It used to skip any
  navigation already loaded on the instance, which only mattered once instances were
  shared.

Unchanged: `asNoTracking()` (new instances, database values, nothing tracked). `select()`
projections, `raw()` SQL and full-text `search()` rows are tracked as before but never
identity-resolved, so a partial row never stands in for the whole entity. Saved entities
are still detached after `saveChanges()`. If an edit re-tracks such an older instance while
a newer clean copy of the row is tracked, the instance with the pending change is the one
queries return, and after it is saved the next read loads the row again.

**New: one-time warning for large tracked sets.** When a context tracks 10,000 entities it
logs one warning (through `configureLogging`'s logger) that names `asNoTracking()`,
`setQueryTrackingBehavior('no-track')`, `clearChangeTracker()` and per-request contexts.
Change the threshold with `context.setTrackedEntityWarningThreshold(n)` or
`MASTERRECORD_TRACKED_WARN_THRESHOLD=<n>`; `0` turns it off.

Internals: an index keyed by table + primary key sits beside `__trackedEntitiesMap` and is
kept in step by `__track`, `__untrack`, `__clearTracked`, `attach()` re-homing and the insert
path (once an INSERT assigns the key). A lookup that finds a stale entry drops it. `reload()`
now reads with `asNoTracking()`, because a tracked `findById` would return the instance
being reloaded.

New test: `test/identity-resolution.test.js`. Full suite: 453 pass, 0 fail, 22 live-DB
tests skipped (MySQL/Postgres were not run locally).

## v1.31.1 — better-sqlite3 range back to `>=12.6.2 <14`

**Fix for a build break introduced in 1.31.0.** 1.31.0 raised the floor to
`better-sqlite3@^13.0.3`. An app that pins `better-sqlite3@12` itself could then no longer
share its copy: npm installed a second, nested 13.x under `masterrecord/node_modules`. npm 10
(bundled with Node 20 and 22) runs `node-gyp rebuild` for that copy, which needs Python and
a compiler, so builds on slim images failed (`gyp ERR! find Python`). Three production apps
built with Nixpacks hit exactly this.

- The range is `>=12.6.2 <14` again, as in 1.30: npm shares an app-pinned 12.x, and a fresh
  install still gets 13.x. 12.6.2+ ships prebuilt binaries for Node 22 and 24 (12.11.1 also
  for Node 26), so no compiler is needed on either line.
- New test `test/better-sqlite3-range.test.js` keeps the range from being narrowed again.
  The full suite also passes against `better-sqlite3@12.11.1` (SQLite 3.53.2).
- README install note corrected: 1.31.0 said npm 11.19+ blocks dependency install scripts.
  Only npm 12 does; npm 11 runs them with a notice. The note now has a table for 12.x vs
  13.x on npm 10/11 vs 12 — `deny` is only right on 13.x, and a pinned 12.x must be
  approved under npm 12.

Engines stay at `>=22.12.0`. If you are on 1.31.0 with a pinned `better-sqlite3@12`, upgrade
and re-lock: `npm install masterrecord@^1.31.1` leaves one copy in the lockfile.

## v1.31.0 — security maintenance: Node 22.12+, patched SQLite, clean audit

Node 20 reached end-of-life on 2026-04-30 and no longer receives security releases,
so this release stops claiming it. No API changes.

- **`engines.node` is now `>=22.12.0`.** The `>=20` claim was not backed by anything:
  CI has only run Node 22 and 24, and `better-sqlite3@13` (which the old range already
  resolved to) declares `node >=22`. The README and the docs site have said 22.12+ since
  1.2x; `package.json` now agrees with them. CI runs Node 22, 24 and 26. Use a current
  patch release of your line — the 2026-10-20 Node.js security releases are 22.23.4,
  24.22.1 and 26.12.1.
- **`better-sqlite3` floor raised to `^13.0.3`** (was `>=12.6.2 <14`). 13.0.2 bundles
  SQLite 3.53.4 and fixes table-parameter validation; 12.x bundled an older SQLite.
  13.x ships prebuilt N-API binaries, so SQLite loads even when npm blocks dependency
  install scripts (see the README's install note).
- **`npm audit`: 0 vulnerabilities.** The lockfile now resolves `brace-expansion@5.0.12`
  (GHSA-q2hr-2g5m-vwhr, GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p — DoS via crafted brace
  patterns), reached through `glob` → `minimatch`. Consumers get the fixed version from
  the existing `^` ranges on a fresh install; `npm update` picks it up in an existing app.
  `mysql2` 3.24.6 and `pg` 8.23.1 are in the lockfile; their ranges are unchanged.
- **CI actions moved off the Node 20 runtime:** `actions/checkout@v6`,
  `actions/setup-node@v5`.
- `update-database` no longer prints `💾 Updating snapshot...`. Since 1.30.0 it does not
  write the snapshot (EF semantics); the message was left behind and said otherwise.

Verified: full suite (440 pass, 22 live-DB tests skipped) on Node 22.23.4, 24.22.1 and
26.12.1.

## v1.30.2 — pool reuse is a debug message

Every context a server constructs reuses the process's connection pool, and each
reuse printed `[PostgreSQL] Reusing pool for <db> (refs: N)` (or `[MySQL] …`) with
`console.log`, whatever the log level. A long-running server writes thousands of
these a minute. In CodeBook's production log they buried the one line that said
why a deploy was failing.

Reuse now goes through the logger at `debug`, so it is hidden at the default
`info` level and visible with `configureLogging({ level: 'debug' })`. Creating a
pool, which happens once per process, is logged as before. Nothing else changed:
the refcount is unchanged and still only decides when an idle pool may close.

New test: `test/pool-reuse-log-level.test.js`.

## v1.30.1 — `baseline` is scoped to one context, as everything in EF is

**Data-corrupting bug.** `baseline <ctx> --all` globbed `**/*_migration.js` from the working
directory and recorded **every context's migrations into the one target context's history
table**. In a repo with several contexts that meant a context could end up with 141 history
rows for 8 real migrations, listing migrations owned by entirely unrelated contexts.

This was a divergence from EF, which never searches the filesystem for migrations: EF
resolves them by *ownership* — `IMigrationsAssembly.Migrations` contains only the migrations
whose `[DbContext(typeof(T))]` matches the context being operated on, so another context's
migration is simply not visible. `baseline` now resolves through the context's own snapshot
and migration folder via `MigrationsAssembly`, the same path every other command already
used; it was the only command still globbing from the working directory.

- `baseline <ctx> --all` records only the migrations that context owns.
- `baseline <ctx> <name>` resolves the name through `MigrationsAssembly.getMigrationId()`
  (EF's `MigrationsAssemblyExtensions.GetMigrationId`), so a full id, a file name or the
  bare name all work — and a migration the context does not own is refused with the list of
  the ones it does own, instead of being silently written into its history.
- Removed the unused `__buildSnapshot()` helper, which derived `latestMigration` from the
  history table. 1.30.0 made snapshot writing authoring-only, which orphaned it; with a
  polluted history it could have reported a foreign migration as a context's latest.

**Repairing an already-polluted history.** Upgrading stops new pollution but does not remove
rows already written. For each affected context, delete the history rows naming migrations
that are not in its own migrations folder, then confirm with `masterrecord migrations-status
<ctx>` — it reports recorded-but-missing files, which is exactly what the foreign rows look
like.

New tests: `test/baseline-context-scoped.test.js` — a two-context repo proves `--all` records
only the named context's migrations, that a foreign migration is refused by name and nothing
is written on failure, and that a baselined migration is not replayed by `update-database`.

## v1.30.0 — the snapshot belongs to authoring, as in EF Core (migrations now replay from empty)

**Behaviour change. Read this before upgrading a project with existing migrations.**

EF Core writes the model snapshot when a migration is *authored*: `dotnet ef migrations add`
regenerates `ModelSnapshot`, and `dotnet ef database update` never touches it. That is what
makes every migration a delta between authored states, and it is why a fresh database can
replay them in order.

masterrecord did the opposite. The snapshot was written by `update-database`,
`update-database-all`, `-down`, `-restart`, `-target`, so it recorded **applied database
state**. Any schema created outside migrations — a bootstrap script, a hand-made table, a
half-applied run — got baked into the snapshot, and the next `add-migration` then generated
a migration that *assumed* schema no migration creates. Those migrations worked in the
environment they were authored in and failed on a fresh database. Two `add-migration` calls
in a row also emitted the same change twice, because nothing advanced the snapshot between
them.

- **`add-migration` now advances the snapshot** (and records `latestMigration`).
- **No apply-time command writes the snapshot any more.** Applying only writes the history
  table. The snapshot's writers are now exactly EF's: `add-migration`,
  `enable-migrations`, `enable-migrations-all`, `remove-migration`.
- **`alterColumn` migrations are self-contained.** They emitted `alterColumn(table.X)`,
  resolved against a diff computed at apply time, so they only worked while the snapshot
  lagged. The column definition is now inlined, as `addColumn`/`dropColumn` already did —
  and `down` restores the **old** definition instead of re-applying the new one, which was
  a silent no-op revert.
- This also removes the snapshot churn at its root: `update-database` and
  `update-database-all` can no longer rewrite each other's snapshots, because neither writes.

**Upgrading:** your existing snapshots currently describe applied state, which is the same
starting point `add-migration` already diffs against — so the next migration you generate is
unchanged. From then on the snapshot advances at authoring time. If a project has schema that
no migration creates (a bootstrap script), author catch-up migrations for it and
`masterrecord baseline <context> --all` against the databases that already have it, then
delete the bootstrap — otherwise a fresh database still cannot reach the same schema.

New tests: `test/snapshot-authoring-semantics.test.js` — the snapshot advances on authoring
and not on applying, a second `add-migration` with no model change emits nothing, migrations
replay onto an empty database, and `alterColumn` inlines its definitions.

## v1.29.0 — count() returns a number on Postgres; one snapshot shape across every command

Both found by running against a live PostgreSQL 16.15 server. Neither was a regression —
both predate the 1.2x series — but both are real.

- **Fix: `count()` was engine-dependent.** Postgres `count(*)` is `bigint`, and
  node-postgres returns `int8` as a **string** so a count past 2^53 cannot silently lose
  precision. Un-cast, `count()` returned `"0"` on Postgres and `0` on SQLite: `n === 0`
  was never true, `n + 1` produced `"01"`, and `>` still worked by coercion — so it failed
  *selectively*, which is the worst kind. Fixed the way EF Core's Npgsql provider fixes
  it — **cast in SQL**, `count(*)::int`, so the driver returns a native integer rather
  than repairing the value in the client. `COUNT` inside `groupBy().aggregate()` is cast
  too; `SUM`/`AVG` are deliberately not, since they can be fractional. (As in EF, whose
  `Count()` is an int32, this overflows past ~2.1 billion rows; EF's answer there is
  `LongCount()`.) `sum`/`avg`/`min`/`max` already coerced correctly — `count()` was the gap.
- **Fix: the two migration commands wrote different snapshots.** `update-database`
  recorded `latestMigration` but omitted `contextSeedConfig`; `update-database-all` did
  the reverse — so running one after the other rewrote the same files back and forth, and
  the batch command recorded `latestMigration: null` even after applying migrations. All
  commands now build the snapshot through one helper, and `latestMigration` comes from the
  **history table** (what actually applied) rather than the last file on disk, so a
  partially-failed run cannot claim a migration it never ran. Verified on live Postgres:
  `update-database` -> `update-database-all` -> `update-database` now produce byte-identical
  snapshots.

New tests: `test/count-returns-number.test.js` (generated SQL per engine + behaviour), plus
a `count()` type assertion in the live cross-engine suite.

## v1.28.1 — the package no longer contradicts its own engine requirement

- **Fix:** `package.json` declared `engines.node: ">=20.0.0"` while depending on
  `commander@^15`, which itself requires `>=22.12.0`. Every Node 20 consumer got an
  `EBADENGINE` warning on install, and the promise of Node 20 support was not actually
  backed by the dependency tree. Pinned to `commander@^14.0.3`, whose own requirement is
  `>=20` — matching what masterrecord claims. No API changes: the CLI uses only
  `command/option/action/alias/description/version/parse`, stable across both majors.

Also validated in this release cycle, against a live PostgreSQL 16.15 server rather than
SQLite: `update-database-all` (the production deploy path) applying a migration and being
a no-op on re-run, `migrations-status`, `update-database-down` (transactional since 1.26.0
— table dropped and history row removed), correct Postgres column types including
`boolean` and temporal columns as `TEXT`, and the history table carrying `product_version`.

## v1.28.0 — `ensureCreated()` actually works on MySQL/Postgres (found by live testing)

The first live run of the cross-engine suite, against a real PostgreSQL 16.15 server,
found that **`ensureCreated()` could never work on MySQL or Postgres when the database did
not exist** — which is the one case it exists for. The context cannot connect without an
existing database, so it threw during initialization long before `ensureCreated()` ran. It
only appeared to work on SQLite, where opening the file creates it.

- **Fix:** `exists()` and `create()` now run over an **admin connection** (the `postgres`
  maintenance database; MySQL with no database selected) instead of the context's own
  engine, so they work when the target database is absent — the approach EF's providers
  take. After creating it the context's pool is reopened and the context marked ready, so
  its stale rejected init promise is not re-awaited.
- **Fix:** `context.database` no longer fails outright when the database is missing; that
  is the state `ensureCreated()` is for. Any other connection error still propagates.
- Verified end to end on live PostgreSQL 16.15: `CREATE DATABASE` -> `EnsureCreated`
  (schema) -> insert/read -> history + `ProductVersion` -> `baseline()` -> `EnsureDeleted`
  (`pg_terminate_backend` + drop from the maintenance database), with no scratch databases
  or stray tables left behind.
- The cross-engine suite is safe against a shared server by default — it only creates and
  drops its own `MrEfProbe*` tables. The create/drop-database lifecycle is opt-in with
  `MR_TEST_ALLOW_CREATE_DB=1`.

## v1.27.0 — `Migrator.GenerateScript` and `HasPendingModelChanges`: EF's `IMigrator` is now complete

1.26.0 moved applying into `Migrator`; this finishes the interface. EF's `IMigrator` is
`Migrate` / `GenerateScript` / `HasPendingModelChanges`, and every masterrecord CLI command
is now a shell over it — there is no second implementation of anything left.

- **`Migrator.generateScript(from, to, { idempotent, appliedMigrations })`** (EF:
  `GenerateScript`). `from` omitted or `'0'` scripts from an empty database and emits the
  history-table bootstrap first, exactly as EF does; `appliedMigrations` scripts against
  what a live database has actually applied, which is what `masterrecord script` passes.
  `--idempotent` wraps each migration in a "only if not already applied" guard (Postgres
  `DO $MR$ … IF NOT EXISTS …`); SQLite and MySQL refuse it, as EF's SQLite provider does.
- **`Migrator.hasPendingModelChanges()`** and `context.database.hasPendingModelChanges()`
  (EF: `HasPendingModelChanges`) — true when entities have changed since the last migration.
- **`context.database.generateMigrationScript()`** for the same thing from an app.
- **`masterrecord script` delegates to it** and gained `--idempotent`.
- **Fix:** the generated script recorded each migration with a *parameterized* insert
  (`VALUES (?, ?)` plus a `-- params:` comment), which is not runnable SQL — the point of
  the command is to hand a DBA something they can execute. It now emits literal values via
  `HistoryRepository.getInsertScript`.
- **`migrations-status` and `remove-migration`** read history through `HistoryRepository`
  instead of their own SQL. The last of the duplicated migration helpers
  (`__getAppliedMigrations`, `__recordMigrationApplied`, `__getAppliedMigrationRows`,
  and the `_masterrecord_migrations` string constant) are deleted — **139 lines of
  duplication removed across 1.26.0 and 1.27.0**.

New tests: `generateScript` (runnable output, applies nothing, pending-only, SQLite refusing
idempotent) and `hasPendingModelChanges` in `test/ef-migrator-apply.test.js`.

## v1.26.0 — one migration code path: `Migrator.Migrate` (EF), and the CLI is a thin shell over it

EF's `IMigrator` is `Migrate` / `GenerateScript` / `HasPendingModelChanges` — applying
migrations *is* the Migrator, and `dotnet ef database update` is a thin shell over it.
masterrecord had the apply logic living inside the `update-database` CLI command instead,
with `update-database-all`, `update-database-down` and `remove-migration` each carrying
their own copy. That is now one path.

- **`Migrator.migrate(target)`** applies and reverts: no target applies everything pending,
  a migration id migrates up or down to it, and `'0'` (EF's `Migration.InitialDatabase`)
  reverts everything, newest first. Each migration is applied **atomically with its history
  row** and recorded as it goes, so an interrupted run resumes where it stopped.
- **`context.database.migrate()`** — EF's `context.Database.Migrate()`, callable from an app
  at startup, not just from the CLI. It discovers the snapshot and migration files, or takes
  them explicitly.
- **`update-database`, `update-database-all`, `update-database-down` and `remove-migration`
  now all delegate to `Migrator`**, and 71 lines of duplicated apply logic were deleted
  (`__applyMigrationStep`, `__ensureMigrationsTable`, `__removeMigrationApplied`).
- **Fix:** `update-database-down` ran `down()` **outside any transaction** — a failed
  rollback could leave a half-reverted schema with the history row still present. Rolling
  back now uses the same per-migration transaction as applying.
- **Fix:** every migration opens its own context (its schema constructor builds one); it is
  now released after the migration runs. Only `update-database-all` did this before, so
  single-context runs leaked a connection per migration.

New tests: `test/ef-migrator-apply.test.js` (apply-all and idempotency, targeted up/down,
revert-to-`'0'`, and `context.database.migrate()`).

## v1.25.0 — EF's Migrator planning: getMigrations / getPendingMigrations

Completes the read half of EF's `DbContext.Database` surface. Ported from Entity
Framework Core (see `THIRD-PARTY-NOTICES.md`).

- **`Migrator`** (`Migrations/Migrator.js`) — EF's `PopulateMigrations` planning, faithfully:
  no target applies every unapplied migration; the `'0'` target (EF's
  `Migration.InitialDatabase`) reverts every applied one, newest first; a target id applies
  unapplied migrations up to and including it and reverts applied ones after it. Applied-id
  matching is case-insensitive, as in EF. `plan(target)` reads the live history table.
- **`MigrationsAssembly`** (`Migrations/MigrationsAssembly.js`) — EF's `IMigrationsAssembly`
  over `<timestamp>_<Name>_migration.js` files, with `getMigrationId()` resolving a full id,
  a file name or the bare migration name (and reporting ambiguity).
- **`context.database.getMigrations()` / `.getPendingMigrations()`** (EF: `GetMigrations` /
  `GetPendingMigrations`). A non-empty pending list means the schema is behind the code —
  a useful startup or health check.
- **Fix (ordering):** `getAppliedMigrations()` returned rows in the history table's
  lexicographic `ORDER BY`, so `1000_Beta` sorted before `900_Alpha`. Migration ids are
  epoch milliseconds and only the same width by coincidence, so ids are now ordered
  chronologically by a comparator (`Migrations/migrationId.js`) shared with
  `MigrationsAssembly` — the files on disk and the rows in the table can no longer disagree
  about what the next migration is.

Applying migrations remains the `masterrecord update-database` CLI's job; this release is
the planner it and your app can both ask. New tests: `test/ef-migrator-planning.test.js`.

## v1.24.2 — reserved-word entity names work end to end on SQLite

- **Fix (SQLite):** `buildFrom` emitted `FROM Order AS ran` unquoted, so every query
  against an entity named with a SQL reserved word (`Order`, `Group`, `Transaction`,
  `Index`…) failed with `near "Order": syntax error`. It is now bracket-quoted like every
  other table reference in that engine. Together with the DDL quoting in 1.24.0, a
  reserved-word entity now creates, inserts, queries, filters, counts, updates and deletes
  normally. MySQL (backticks) and Postgres (`_q()`) already quoted correctly — this was
  SQLite-only. New test: `test/reserved-word-entity.test.js`.
- **Fix (tooling):** `mySQLEngine.js` contained a literal NUL byte — a deliberate delimiter
  in a composite cache key, but written as a raw byte rather than the `\u0000` escape. That
  made the file count as binary, so `grep` skipped it **silently**: no search of the
  repository ever matched anything in the MySQL engine. Same runtime value, now written as
  an escape; the file is UTF-8 text again and searchable.

## v1.24.1 — MySQL/Postgres coverage for the EF port, and a Postgres `ensureDeleted` fix

1.24.0's MySQL and Postgres providers shipped without ever being executed — masterrecord
has no live cross-engine suite (`docker-compose.test.yml` advertises `MR_TEST_MYSQL_URL` /
`MR_TEST_PG_URL`, but nothing read them). Reviewing and testing those paths found a real bug:

- **Fix (Postgres):** `ensureDeleted()` issued `DROP DATABASE` on the context's own
  connection, which Postgres always rejects — *"cannot drop the currently open database"*.
  It now closes the context's pool, connects to the `postgres` maintenance database,
  terminates any other backend attached to the target, and drops from there — the shape
  EF's Npgsql provider uses and the one masterrecord's own
  `_createPostgresDatabaseFromConfig()` already used for CREATE.
- **Fix (MySQL):** `ensureDeleted()` likewise drops through an admin connection with no
  database selected, after closing the context pool. Dropping the schema a live pool points
  at left every pooled connection referring to a database that no longer existed.
- **Hardening:** a database name that is not a plain identifier is now refused rather than
  interpolated into `DROP DATABASE` (the same rule the schema layer already applied to CREATE).
- **Tests:** `test/ef-provider-sql.test.js` drives the HistoryRepository and
  RelationalDatabaseCreator SQL for **all three engines** with a context that captures
  statements instead of running them — no database required, so MySQL/Postgres SQL
  generation is covered on every `npm test`. `test/ef-cross-engine.integration.test.js`
  adds real end-to-end coverage (EnsureCreated → query → history → baseline → EnsureDeleted
  against a scratch database), skipped unless `MR_TEST_MYSQL_URL` / `MR_TEST_PG_URL` are set.

## v1.24.0 — EF Core's database-creation and migrations-history object model

Ported from Entity Framework Core (dotnet/efcore, MIT — see `THIRD-PARTY-NOTICES.md`),
preserving EF's class structure, method names and algorithms.

- **`context.database`** — EF's `DbContext.Database` facade: `ensureCreated()`,
  `ensureDeleted()`, `canConnect()`, `hasTables()`, `generateCreateScript()`,
  `getAppliedMigrations()`, `getAppliedMigrationRows()`, `baseline()`.
- **`RelationalDatabaseCreator`** (`Migrations/RelationalDatabaseCreator.js`) with SQLite,
  MySQL and Postgres implementations: `exists`, `create`, `delete`, `hasTables`,
  `createTables`, `ensureCreated`, `ensureDeleted`, `generateCreateScript`, `canConnect`.
  **`ensureCreated()` is all-or-nothing, exactly as in EF**: it creates the database and the
  model's tables only when the database has *no tables at all*, and never alters an existing
  table. It does not use migrations — use it for tests, prototypes and cold starts, and
  migrations for a schema that has to evolve.
- **`HistoryRepository`** (`Migrations/HistoryRepository.js`) — the migrations history table
  as a first-class, overridable abstraction (EF's `__EFMigrationsHistory`): `exists`,
  `create`, `createIfNotExists`, `getAppliedMigrations`, `getInsertScript`,
  `getDeleteScript`, `recordApplied`, `recordReverted`, and EF's
  `getBeginIfNotExistsScript`/`getEndIfScript` idempotency hooks (implemented for Postgres;
  SQLite refuses them, as EF's SQLite provider does). masterrecord's existing
  `_masterrecord_migrations` table and its column names remain the defaults, so nothing
  changes for existing databases; EF's `ProductVersion` is added as a nullable
  `product_version` column the first time history is written.
- **`HistoryRow`** (`Migrations/HistoryRow.js`) — EF's history row, plus `appliedAt`.
- **Baselining** — `ctx.database.baseline(migrationId)` and `masterrecord baseline <context>
  [migration] [--all]` record a migration as applied **without running it**: EF's documented
  way to bring a database that already has the schema under migration control.
- **CLI**: `masterrecord ensure-created <context>` (EF `EnsureCreated`),
  `masterrecord ensure-deleted <context> --force` (EF `EnsureDeleted`; refuses without
  `--force`), `masterrecord baseline`. `ensure-created` works on a project with no
  migrations yet, so a cold start no longer needs a hand-written bootstrap script.
- **Subpath exports opened** for `Migrations/HistoryRow`, `Migrations/HistoryRepository`,
  `Migrations/RelationalDatabaseCreator`, `Migrations/DatabaseFacade` and
  `Migrations/contextInit` — the last of which previously forced callers to bypass the
  package's `exports` map to reach `instantiateReadyContext`.
- **Fix (SQLite DDL):** `createTable`/`dropTable`/`renameTable` now quote the table name,
  as the MySQL and Postgres builders already did. An entity named with a reserved word
  (`Order`, `Group`, `Transaction`…) previously failed to create with
  `near "Order": syntax error`. Note that **queries** against such a table still fail —
  the query builder does not yet quote table names.

New tests: `test/ef-database-creator.test.js`.

## v1.23.0 — entity property reads ~16x faster (shared prototype per entity type)

- **Perf:** every entity of a type now shares **one prototype** and keeps its backing slots (`_<col>`, `_<nav>`, `__loading_<nav>`) as **non-enumerable own properties**. Before, each row got a fresh `{}` prototype holding its slots, so every entity had its own V8 hidden class and `entity.col` was a megamorphic accessor read: **~326 ns/read** (both tracked and `asNoTracking()`), i.e. an O(n²) loop over two 2 000-row tables took seconds and over larger tables minutes. Now **~20 ns/read**; the 2 000×2 000 nested loop went from 2.07 s to 0.19 s. EF Core entities are POCOs — a property read should cost about what a plain object read costs.
- Public shape is unchanged: `Object.keys(entity)` / `JSON.stringify` / `{ ...entity }` still expose only columns; navigation getters, `asNoTracking()`, change tracking, `Object.create(entity)` clean models (engine idiom: reads walk the chain, writes reach the owner through the entity's `__self`) all behave as before. Internal slot access is centralized in `tools.slotOwner/getSlot/setSlot/hasSlot/deleteSlot` (code that poked `Object.getPrototypeOf(entity)['_col']` must use these).
- Guidance still holds for hot loops: prefer `asNoTracking()` for read-only queries (no tracking bookkeeping per row) and build one-pass `Map`s instead of nested loops.

New test: `test/entity-layout-read-performance.test.js`.

## v1.22.1 — boolean columns materialize as booleans on read (fix)

- **Fix:** `db.boolean()` columns are now materialized as real `true`/`false` when rows are read (`toList()/find()/single()/first()`, tracked or `asNoTracking()`), matching EF Core value conversion. SQLite stores booleans as INTEGER `0/1` and MySQL as `TINYINT(1)`/`BIT(1)`, so an entity read back exposed `1`/`0` (an API echoed `{ published: true }` after the insert but `{ published: 1 }` after a later read/update). `null` is preserved; other types are untouched; a custom `transform()` still wins. Implemented as `FieldTransformer.materialize(value, fieldDef)`, applied on the single row→entity path.
- Found validating the `master new` scaffold end to end. New test: `test/boolean-materialization.test.js`.

## v1.22.0 — owned / complex types as JSON (EF Core `OwnsOne(...).ToJson()` / `ComplexProperty`)

- **`db.owned(Address)`** stores the value as JSON in one column and **hydrates it into the class on read**; **`db.owned()`** for plain objects/arrays. Serialization is automatic (a custom `transform()` still wins).
- **Nested mutations are detected at `saveChanges()`** — `user.address.city = 'Paris'` or `prefs.tags.push('x')` never touch a column setter, so the context compares the serialized value with the loaded one (EF `DetectChanges` on complex properties) and writes only when it differs; replacing the whole value or setting `null` works as before.

New tests: `test/owned-types.test.js`.

## v1.21.0 — `groupBy().aggregate()` (EF Core GroupBy + Select(g => new { g.Key, g.Count(), g.Sum(…) }))

- **`groupBy('o => o.status'[, 'region'…]).aggregate({ n: 'count', total: ['sum', 'amount'], avg: ['avg', 'amount'] }, { having: { n: ['>', 1] }, orderBy: [['total', 'desc']] })`** → `[{ status, region?, n, total, avg }]`, translated to `SELECT <groups>, <aggregates> … GROUP BY … [HAVING …] [ORDER BY …] [LIMIT/OFFSET]` on SQLite, MySQL and Postgres. `where()/and()`, global query filters (and `ignoreQueryFilters()`), `take()/skip()` apply to the groups. Aggregates: `count`, `sum`, `avg`, `min`, `max`; `having` operators `==, !=, >, >=, <, <=` (parameterized); identifiers are validated, unknown columns/aggregates/aliases fail loudly. `groupBy()` used to throw "not supported".
- `join()` / `leftJoin()` remain unsupported by design — `include()`/`thenInclude()` cover relationship loading; use `ctx.query()` for hand-written joins.

New tests: `test/group-by.test.js`.

## v1.20.0 — composite primary keys (EF Core `HasKey(a, b)`)

- **Two or more `.primary()` columns form a composite key.** DDL on all three engines emits a table-level `PRIMARY KEY (a, b)` (key columns NOT NULL, no inline PRIMARY KEY / auto-increment; an `auto()` column inside a composite key is rejected, as EF rejects identity columns there).
- **UPDATE and DELETE address the row by every key column** (the extra key columns ride in the WHERE like concurrency tokens); bulk deletes of composite-key entities run per row (a `WHERE IN` on one column cannot address them); rows-affected checks still apply.
- **`find(a, b)` / `find({ a, b })` / `findById(a, b)`** (EF `Find(a, b)`), identity-map first; `reload()`, `entry().getDatabaseValues()` and the post-insert read-back of generated columns use every key. Wrong arity fails with a clear message naming the key columns.
- Not supported (documented): FKs *to* a composite-key entity and `manyToMany()` owners with composite keys.

New tests: `test/composite-keys.test.js`.

## v1.19.0 — table-per-hierarchy inheritance (EF Core's default inheritance mapping)

- **`dbset(Cat, { extends: Animal })`** maps a derived model onto its base's table (TPH). The hierarchy table gains a **discriminator column** (`discriminator` by default, values = model names — EF's convention; override with `{ discriminator, value }`) and the derived models' own columns (nullable — rows of other types leave them NULL). Migrations see **one table**; base rows carry the base name.
- **`ctx.Cat` / `ctx.Dog`** query the base table with the discriminator predicate — part of the type mapping, so `ignoreQueryFilters()` never removes it (EF) — and **inserts / `.new()` stamp the discriminator**; updates, `count`, `executeUpdate/Delete`, `find` etc. all scope to the type. **Base-type global query filters apply to derived sets** (EF), and a derived set can have its own.
- **`ctx.Animal` returns the whole hierarchy, each row materialized as its derived type** (a Cat read through the Animal set has `lives` and `__entity.__tph.value === 'Cat'`), so updating it persists as a Cat.
- Misuse fails loudly: derived registered before its base, a derived type declaring its own primary key, conflicting discriminator column names.

New tests: `test/tph-inheritance.test.js` (model/DDL/migrations single table; insert via derived/base/.new(); filtered derived queries; base set materialization; updates through both; base filter on derived; set-based delete per type; misuse).

## v1.18.0 — global query filters inside include() (EF HasQueryFilter on navigations, IgnoreQueryFilters for the whole query)

- **Included navigations honor the target entity's global query filters** (soft delete, tenant…), as in EF Core: `include()` of a navigation whose target has active filters loads through the split loader, whose dbset queries apply them; lazy/explicit loading already did. A filtered-out `belongsTo` parent reads `null`.
- **`ignoreQueryFilters()` / `ignoreQueryFilters([names])` on the root query propagate to every included level** (EF: `IgnoreQueryFilters` applies to the whole query), including `thenInclude()` levels.
- Previously only the root entity was filtered; the joined (SQL) include returned soft-deleted / foreign-tenant rows.
- **SQLite: boolean (and Date / undefined) query parameters are now bindable** — `where('x => x.flag == $$', true)` and boolean query filters threw `SQLite3 can only bind numbers, strings, bigints, buffers, and null`; every statement now normalizes `true/false → 1/0`, `undefined → NULL`, `Date → ISO` (MySQL/Postgres already accepted them).

New tests: `test/include-query-filters.test.js`.

## v1.17.0 — `thenInclude()` and `asSplitQuery()` (EF Core ThenInclude / AsSplitQuery)

- **`include('p => p.tags').thenInclude('t => t.category')`** (chain `thenInclude()` again for deeper levels): implemented as EF's **split query** — after the main query, **one batched query per navigation level** (`IN` on the parent keys, chunked by 500), on every engine; no cartesian explosion, no N+1. Works for belongsTo, hasOne, hasMany, hasManyThrough and manyToMany at any depth; `single()`/`first()` run it too. Levels already hydrated by the eager (SQL) `include()` are reused; the rest are batch-loaded.
- **`asSplitQuery()`** (call before `include()`): every `include()` of the query loads as a separate batched query instead of one joined statement (EF `AsSplitQuery`). Bare navigation names (`include('author')`) are accepted alongside lambdas.
- **`include()` of an implicit many-to-many navigation** (`manyToMany()`) goes through the split loader automatically.
- Loaded collections keep EF's `add()/remove()`; a loaded reference with no related row is `null` (EF) and is **not** lazy-loaded again — `null` in the navigation slot now means "loaded, nothing there", `undefined` means "not loaded".
- Low-level: `ctx.__batchLoadNavigation(parents, nav)`.

New tests: `test/then-include.test.js` (manyToMany → belongsTo with exactly 4 SELECTs for N posts; asSplitQuery hasMany → manyToMany → belongsTo with 5 SELECTs; batched belongsTo include; single()/first(); misuse errors).

## v1.16.0 — many-to-many skip navigations (EF Core 5+ `HasMany().WithMany()`) + collection Add/Remove

- **`db.manyToMany('Tag')`**: the context **synthesizes the implicit join entity** (EF convention: the two entity names in alphabetical order, e.g. `PostTag`) with an auto primary key, `belongsTo()` to both sides (`post_id`, `tag_id`, FK constraints with ON DELETE CASCADE) and a **unique composite index** — registered through `dbset()` so table prefix, FK type resolution, migrations/snapshot, `ctx.PostTag` and the query builders all see it. Declaring the navigation on both sides maps to the same join entity. Options: `{ through, foreignKey, otherKey }` (self-referencing must pass both keys, as EF names them after the navigations).
- **Insert:** `post.tags = [tagEntity, tagId, { label: 'new' }]` — persisted targets are linked by key, **new targets are inserted first** (EF cascade insert), then one join row per element.
- **Load:** `await post.tags`, `ctx.entry(post).collection('tags').load()`, reverse side `await tag.posts` — join → targets, parameterized, every engine.
- **Collections have EF's `add()` / `remove()`** (non-enumerable, JSON-safe) on loaded `hasMany` and `hasManyThrough`/`manyToMany` navigations, plus `ctx.entry(e).collection(nav)` (`load`, `isLoaded`, `add`, `remove`) and `ctx.entry(e).reference(nav)` (`load`, `isLoaded`) — EF's `Entry(e).Collection(n)` / `Reference(n)`. `add()` tracks a join row (or sets the child's FK; new targets/children are added to the tracker), `remove()` schedules the join row for DELETE (or NULLs a nullable FK / deletes an orphan of a required relationship, like EF); nothing hits the database until `saveChanges()`. Duplicate links fail at save on the unique index (EF throws too). Low-level: `ctx.linkNavigation(owner, nav, item)` / `ctx.unlinkNavigation(owner, nav, item)`.
- Explicit `hasManyThrough` navigations gain the same collection API; `_joinSides()` resolves both FK sides (explicit keys first, then by table).

New tests: `test/many-to-many.test.js` (synthesis once for both sides + model/migrations visibility; insert by entity/id/new object; lazy + explicit load both ways; add/remove incl. new target; duplicate rejected; cascade delete of join rows only; hasMany collection add/remove with nullable FK).

## v1.15.0 — health checks on every engine + `remove-migration` (EF `migrations remove`)

- **`await context.healthCheck()`** → `{ healthy, engine, latencyMs, version, … }` on SQLite, MySQL and Postgres (pool counters / server time where the driver exposes them); **never throws** — on failure `{ healthy: false, engine, error }`. **`await context.canConnect()`** (EF `Database.CanConnect()`). Previously only the Postgres sync-connect helper had a health check.
- **`masterrecord remove-migration <context>`** (alias `rm`; EF `dotnet ef migrations remove`): deletes the latest migration file. Like EF it **refuses an applied migration** with instructions, unless **`--force`**, which reverts it first (down, in its own transaction via the atomic step) and updates the snapshot's `latestMigration` to the previous applied one. A pending migration is simply deleted — the snapshot needs no rewrite because masterrecord's snapshot reflects the *applied* database state.

New tests: `test/health-check.test.js`, `remove-migration` cases in `test/migrations-tooling.test.js`.

## v1.14.0 — DDL modeling parity: defaultSql / computed / check (EF HasDefaultValueSql, HasComputedColumnSql, HasCheckConstraint)

Closes the Tier-3 "computed columns / default SQL / check constraints" gap on all three engines.

- **`db.defaultSql('CURRENT_TIMESTAMP')`** (EF `HasDefaultValueSql`): a database-side default *expression*, emitted verbatim (parenthesized when it is not a literal/`CURRENT_*`; on MySQL always parenthesized except literals, because masterrecord maps temporal types to TEXT and MySQL only accepts expression defaults there). Postgres `alterColumn` emits `SET DEFAULT (expr)`. The SQLite schema sync compares the stored expression so a `defaultSql` column no longer looks "changed" on every run.
- **`db.computed('CAST(ROUND(price * 100) AS INTEGER)', { stored })`** (EF `HasComputedColumnSql`): renders `GENERATED ALWAYS AS (expr) STORED|VIRTUAL` (Postgres: STORED only). The ORM **never writes** a computed column — it is skipped on INSERT and UPDATE in all three engines, even when `entry(e).state = 'modified'` marks everything — and its value is **read back onto the entity after INSERT** (EF fetches generated values after `SaveChanges`). SQLite introspection now uses `PRAGMA table_xinfo` so generated columns are seen by schema sync (`table_info` hides them); adding a computed column to an existing SQLite table rebuilds it (SQLite cannot `ADD` a STORED generated column — EF's SQLite provider rebuilds too), and the rebuild's data copy excludes generated columns.
- **`db.check('qty >= 0', 'CK_Product_qty')`** (EF `HasCheckConstraint`): `[CONSTRAINT name] CHECK (expr)` on the column, all engines; violations surface as the engine's constraint error on `saveChanges()`.
- **DB defaults are read back after INSERT** when the entity left the column unset (`default()` / `defaultSql()`), so a later full `Update()` writes the real value instead of NULL over the database default.
- Contradictory modeling (`computed()` + `default()`/`defaultSql()`/primary/auto) fails loudly, naming the column.
- **Bug fixed (1.12.0):** `entry(e).state = 'modified'` marked entity metadata (`__compositeIndexes`) as a dirty column (`no such column: __compositeIndexes`) and used the FK *column* name for `belongsTo` fields, which the engines could not resolve. New `_scalarFields()` marks exactly the writable fields.
- Shared `Migrations/ddlClauses.js` renders the clauses for SQLite / MySQL / Postgres identically.

New tests: `test/ddl-modeling.test.js` (all three builders: DEFAULT expr / GENERATED ALWAYS AS STORED|VIRTUAL / CHECK with and without name, Postgres STORED-only and `SET DEFAULT (expr)`, contradictory options; SQLite end-to-end: default applied, computed derived + read back + never written on INSERT/UPDATE incl. full `Update()`, recomputed, DB default preserved, CHECK enforced, schema sync sees the generated column and is idempotent without losing rows).

## v1.13.0 — navigation loading done the EF way (explicit/lazy loading, fix-up) + async query cache

Closes the three "outright bugs" from the EF gap analysis addendum.

- **Explicit loading** (EF `Entry(e).Reference(n).Load()` / `Collection(n).Load()`): `await ctx.entry(e).load('nav')`, `ctx.loadNavigation(e, 'nav')`, `ctx.entry(e).isLoaded('nav')` / `ctx.isNavigationLoaded(e, 'nav')`. Works for `belongsTo`, `hasOne`, `hasMany` and `hasManyThrough` on **every engine**, through the normal parameterized query builder (the old getter issued SQLite-shaped SQL with the key *value* interpolated into the lambda — a string key with a quote broke it, and it was an injection surface).
- **Lazy loading adapted to async drivers:** reading an unloaded navigation with lazy loading on (default) returns a Promise that loads it **once** and caches it (`await post.author`); after that (or after `include()`/explicit load) the read is synchronous. With `lazyLoadingOff()` an unloaded navigation reads `null` (EF). Errors are thrown, not returned as strings. An un-awaited lazy read can no longer crash the process with an unhandled rejection.
- **Relationship fix-up (EF):** `post.author = someAuthor` sets `post.author_id` and marks the entity dirty; changing `post.author_id` invalidates a previously loaded `post.author` so the next read re-resolves instead of returning a stale parent; the legacy idiom `post.author = authorId` still works and keeps the FK column in sync.
- **Engines never persist a navigation object.** All three engines read the FK value for a `belongsTo` field through one helper (`Tools.foreignKeyValue`) — an assigned entity → its key, an assigned primitive, or the FK column — and never through the navigation getter. Previously a loaded navigation (or the lazy Promise) could leak into the UPDATE (`Type mismatch … got object`), and invoking the getter on the engines' derived clean model wrote the lazily-loaded parent as an own property on the real entity, shadowing the slot (saves then wrote the *old* key).
- **Inserts** accept a parent entity, an id on the navigation, or the FK column, on plain `new Model()`, `.new()` and `add()`-ed objects; an already-persisted parent assigned to a `.new()` entity is no longer re-INSERTed (`INSERT failed: No columns to insert`) — its key is used (EF fix-up). `.new()` no longer assigns a random `__ID` (same identity-map collision class fixed for queried entities in 1.5.12).
- **`RedisQueryCache` actually works:** `.cache()` reads now `await` the cache `get()`, so an async cache returns the entity rather than a Promise-of-entity being treated as a hit.

New tests: `test/navigation-loading.test.js` (lazy belongsTo via a string PK containing a quote, caching, fix-up on entity assignment and persisted FK; explicit `entry().load()` for hasMany/hasOne/hasManyThrough incl. empty; `lazyLoadingOff()` → null then explicit load; FK-column change invalidating a loaded parent; legacy id assignment; inserts via entity/id/FK column on plain and `.new()` objects). Full suite green (0 fail, 370 pass, 20 gated skipped); 0 lint errors.

## v1.12.0 — query & change-tracker ergonomics (EF Find, Entry, aggregates, ThenBy, Distinct, Any, context.Add/Remove)

Closes gap-analysis #8, #9 and most of #11.

- **`ctx.Model.find(pk)`** (EF `Find`): checks the identity map first and returns the tracked instance **without a query**; otherwise loads (and tracks). `findById` remains the always-query form.
- **`ctx.entry(entity)`** (EF `DbContext.Entry`): `state` (get/set: `track`/`modified`/`insert`/`delete`/`detached`; setting `modified` with no dirty fields marks every column like EF `Update()`), `originalValues`, `currentValues`, `isModified(field?)`, `reload()`, `getDatabaseValues()` (live row, ignores query filters, doesn't touch the entity), `detach()`. **`ctx.hasChanges()`** (EF `ChangeTracker.HasChanges`) and **`ctx.entries([model])`** (EF `ChangeTracker.Entries`).
- **Aggregates `sum/avg/min/max(field)`** on any query (EF `Sum/Average/Min/Max`), honoring `where`/`and` and global query filters; `sum` of no rows is `0`, the others `null`. Engines gain `getAggregate`.
- **`thenBy(field|lambda)` / `thenByDescending`** (EF `ThenBy`): secondary sort keys with independent directions on all three engines; **`distinct()`** (EF `Distinct` → `SELECT DISTINCT`); **`any([predicate, ...args])`** (EF `Any`) — the readme documented `.any()` for years but it never existed; **`toObjectList(options)`** (plain-object DTO list, not tracked).
- **`pluck(field)` is now a SQL projection** (`SELECT <field>` with no tracking) instead of loading full entities and mapping in JS.
- **`ctx.add(entity)` / `ctx.remove(entity)` / `addRange` / `removeRange`** (EF `DbContext.Add/Remove`) — the readme documented `context.remove(entity)` which did not exist; they resolve the owning dbset by entity metadata or constructor name.
- **`join()`, `groupBy()`, `leftJoin()` now throw a clear `not supported yet` error** with the alternative to use — they were empty bodies returning `undefined`, so chaining off them threw a bare `TypeError`.
- Not in this release (documented limitation): `thenInclude`, `groupBy`/`join` translation.

New tests: `test/query-ergonomics.test.js` (identity-map `find` with no SQL; entry state/original/current/isModified/getDatabaseValues/detach, hasChanges, entries; aggregates incl. empty-set semantics and invalid column; orderBy+thenBy/thenByDescending ordering, distinct, any, toObjectList, pluck selects only its column; context add/remove; loud stubs). Full suite green (0 fail, 366 pass, 20 gated skipped); 0 lint errors.

## v1.11.0 — migrations tooling: atomic apply, `script`, `migrations-status`, `--connection`, latest-migration id (EF parity)

Closes gap-analysis #7.

- **Each migration now applies atomically** (EF Core: one transaction per migration). The migration's DDL/DML **and its tracking-table row** commit or roll back together, so a failing migration can no longer leave a half-applied schema. PostgreSQL: `BEGIN…COMMIT`. SQLite: transactional too, with FK enforcement switched off *before* the transaction and restored after (SQLite's `PRAGMA foreign_keys` is a no-op inside a transaction and the table-rebuild path depends on it — exactly EF's SQLite approach). MySQL: DDL implicitly commits, so atomicity isn't possible there (EF documents the same); it runs as before. Used by `update-database` and `update-database-all`.
- **`masterrecord script <ctx> [-o file]`** (EF `migrations script`): prints the SQL that `update-database` *would* run for pending migrations — DDL plus the tracking-table insert, per migration — **without applying anything**. Introspection still runs against the live database so the plan is accurate; execution is captured instead of performed.
- **`masterrecord migrations-status <ctx>`** (EF `migrations list`): applied migrations with timestamps, pending ones, recorded-but-missing files, and the snapshot's latest migration.
- **`--connection <json>`** global option (EF `--connection`): a JSON connection config (optionally keyed by context name) overriding the environment file for that run, e.g. `update-database AppContext --connection '{"type":"sqlite","connection":"./tmp/"}'`. Honored by `context.env()` via `MASTERRECORD_CONNECTION_OVERRIDE`.
- **Snapshot records `latestMigration`** (EF 11): two branches that each add a migration now conflict on merge, surfacing a divergent migration tree instead of silently diverging.
- Internals: `__applyMigrationStep`, `__resolveMigrationPlan`, `__getAppliedMigrationRows` helpers in the CLI.

New tests: `test/migrations-tooling.test.js` (status before/after + snapshot latest id; `script` emits DDL + tracking insert and leaves the DB untouched, `--output` file; a failing migration is rolled back atomically with nothing recorded; `--connection` override creates the DB at the overridden location). Full suite green (0 fail, 360 pass, 20 gated skipped); 0 lint errors.

## v1.10.0 — pluggable logging with parameter redaction (EF LogTo/EnableSensitiveDataLogging) + retry on transient failures (EF EnableRetryOnFailure)

Closes gap-analysis #5 (resiliency) and #6 (logging/diagnostics), the way EF Core does them.

**Logging (`logging.js`, `masterrecord.configureLogging(...)`)**
- **Behavior change (security):** SQL is **no longer logged by default**. Previously every SQL statement **with its parameter values** was printed whenever `NODE_ENV !== 'production'` — PII and secrets in dev logs. Like EF, nothing is logged unless you ask (`configureLogging({ logSql: true })` or `LOG_SQL=true`), and **parameter values are redacted to `?` by default** — opt in with `sensitiveData: true` / `MR_SENSITIVE_LOGGING=true` (EF `EnableSensitiveDataLogging`).
- Pluggable `logger` (`{ debug, info, warn, error }`, default `console`) and min `level`; `slowQueryMs` warns on slow commands **even when SQL logging is off** (`MR_SLOW_QUERY_MS`); migration DDL logged at `info` unless `migrations: false` / `MR_SILENT_MIGRATIONS=true`; failed commands logged at `error` with duration.
- All three engines route **every** command (reads, writes, DDL, raw) through one timed path that feeds the logger and the `command` event; the SQLite no-param `_execute` path (previously unobserved) is included. Query-cache debug chatter now goes through the logger at `debug` instead of `console.debug` in non-production.
- `masterrecord.getLoggingConfig()`; exports `masterrecord/logging`.

**Connection resiliency (`resilience.js`, `ctx.setRetryOnFailure(...)`, `masterrecord.configureRetry(...)`)**
- Retries operations on **transient** errors with capped exponential backoff + jitter (EF's execution strategy): SQLite `SQLITE_BUSY`/`LOCKED`, MySQL deadlock/lock-wait-timeout/too-many-connections, Postgres `40001`/`40P01`/`57P0x`/`08xxx`, and network `ECONNRESET`/`ETIMEDOUT`/`PROTOCOL_CONNECTION_LOST` on any engine. Non-transient errors (constraints, syntax, `ConcurrencyError`) are never retried.
- Applies to queries (`toList`/`single`/`count`…), `saveChanges()` (the whole unit of work is re-run; a failed attempt rolled back and left entities dirty) and `executeUpdate`/`executeDelete`. **Not** inside an explicit transaction (EF: the transaction is the retry unit). Off by default (EF default); per-context `setRetryOnFailure({ maxRetries, maxDelayMs, baseDelayMs, onRetry })` or `false`; process-wide default via `masterrecord.configureRetry(...)`. A `retry` event `{ attempt, maxRetries, delayMs, error }` fires before each wait. `masterrecord.isTransientError(err, engine)`; exports `masterrecord/resilience`.

New tests: `test/logging-redaction.test.js` (nothing logged by default; SQL logged with redacted params; values only when opted in; slow-query warning with logSql off; migration DDL at info / silenced; failed command at error; config validation) and `test/retry-on-failure.test.js` (classifier per engine; query retry with `retry` events and exhaustion; non-transient not retried; no retry inside a transaction; saveChanges retry commits exactly once; global default + per-context override). Full suite green (0 fail, 356 pass, 20 gated skipped); 0 lint errors.

## v1.9.0 — named global query filters (EF HasQueryFilter) + context events/interceptors

Closes gap-analysis #4 (query filters) and #10 (context-level interceptors) — together they deliver EF's soft-delete, multi-tenancy and audit recipes.

**Global query filters (EF Core `HasQueryFilter`, named filters in EF 10, `IgnoreQueryFilters`)**
- `this.dbset(Blog).queryFilter('softDelete', 'b => b.deletedAt == null').queryFilter('tenant', 'b => b.tenantId == $$', ctx => ctx.tenantId)` (or `ctx.queryFilter('Blog', name, lambda, ...args)`; omit the name for a single unnamed filter). The predicate is a normal where-lambda.
- Applied to **every** query on the entity: `toList`/`single`/`first`/`last`/`exists`/`findById`/`count` **and** `executeUpdate`/`executeDelete` (EF applies filters to ExecuteUpdate/Delete too). Composes with the user's `where()`/`and()` regardless of lambda alias.
- **Named**: several coexist; `query.ignoreQueryFilters()` drops all for that query, `ignoreQueryFilters(['softDelete'])` drops only those (EF 10). `ctx.removeQueryFilter(model, name)`.
- Args may be **functions evaluated at query time with the context** — the EF pattern of a filter referencing a DbContext field (`tenantId`).
- Known limitation (documented): filters apply to the root entity of a query, not yet inside `include()`d navigations.

**Events / interceptors (EF `SavingChanges`/`SavedChanges`/`SaveChangesFailed`, `ChangeTracker.Tracked`/`StateChanged`, `IDbCommandInterceptor`)**
- `ctx.on(event, handler)` / `once` / `off` (returns an unsubscribe fn). Events:
  - `savingChanges { context, entries }` — runs **before** the flush and may mutate entities (audit columns) or convert a delete into a soft-delete (`entity.__state = 'modified'; entity.deletedAt = …`); the change set is **re-collected afterwards** so those edits ship in the same save. Async handlers are awaited.
  - `savedChanges { context, entries }` after commit; `saveChangesFailed { context, entries, error }` before the error is rethrown.
  - `tracked { context, entity }` when an entity enters tracking; `stateChanged { context, entity, state }` when it becomes dirty.
  - `command { sql, params, durationMs, engine, error? }` for **every** SQL statement — engines now carry a command-observer set (`addCommandObserver`/`removeCommandObserver`); contexts attach on `on('command')` (also after init) and detach on `close()`. This is the hook Phase 5 logging/slow-query reporting builds on.

New tests: `test/query-filters.test.js` (apply to list/count/single/findById, compose with user where incl. different alias, ignore all / ignore by name, query-time function args, executeUpdate/executeDelete respect filters, removeQueryFilter + ctx.queryFilter form) and `test/context-events.test.js` (audit-column stamping via savingChanges + savedChanges, delete→soft-delete conversion, saveChangesFailed with error, tracked/stateChanged, command observer with timing, once/unsubscribe). Full suite green (0 fail, 348 pass, 20 gated skipped); 0 lint errors.

## v1.8.0 — executeUpdate / executeDelete (EF ExecuteUpdate/ExecuteDelete) + set-based bulk ops

Closes gap-analysis #3. Set-based writes that run **one SQL statement** over the rows a query selects, **bypass the change tracker**, execute immediately, and return rows affected — exactly EF Core's `ExecuteUpdate`/`ExecuteDelete`.

- **`query.executeDelete()`** — `DELETE … WHERE <the query's own compiled WHERE>`; returns rows affected.
- **`query.executeUpdate({ col: value, … })`** — `UPDATE … SET … WHERE <compiled WHERE>`; values are parameterized and run through the column's transformer; returns rows affected. To reference existing values (EF's `SetProperty(b => b.Views, b => b.Views + 1)`) use the new **`sql`** tag: `executeUpdate({ views: sql\`views + 1\` })` (`masterrecord.sql` / `import { sql } from 'masterrecord/sql'`). The tag **refuses interpolations** so raw fragments can't smuggle values — dynamic values go in ordinary (parameterized) setters. Validates columns; refuses to update the primary key; `include()`/`raw()` are rejected.
- Both reuse the engine's own WHERE compiler (same alias, same parameters), so the affected rows are exactly what the equivalent `toList()` would return. Inside `ctx.transaction()` they join the transaction; otherwise each is an autocommit statement (EF semantics). They invalidate the query cache for the table and serialize with other units of work on the shared connection.
- Engines: `executeUpdate(query, entity, setters)` / `executeDelete(query, entity)` on all three (MySQL uses the multi-table `DELETE alias FROM t AS alias` form so it works on every version; Postgres renumbers SET params after the WHERE's `$n`).
- **`ctx.bulkUpdate` / `ctx.bulkDelete` are now genuinely set-based**: `bulkDelete` is one `DELETE … WHERE pk IN (…)` (returns rows affected); `bulkUpdate` is one UPDATE per item in a single transaction with rows-affected checks — **no per-row SELECT**, no tracker round-trip (previously `findById` + `saveChanges()` per id: N SELECTs and N transactions, despite the docstring).
- `masterrecord` now also exposes `ConcurrencyError` and `RawSql`.

New tests: `test/execute-update-delete.test.js` (exact-row update with parameterized + `sql` setters and no tracker involvement; whole-table update; `sql` interpolation refused; column/PK validation; exact-row delete; join/rollback inside a transaction; cache invalidation; bulk ops issue no SELECTs and still fail on a missing id). Full suite green (0 fail, 339 pass, 20 gated skipped); 0 lint errors.

## v1.7.0 — FOREIGN KEY constraints in DDL (EF referential integrity) + rename advisories in migrations

Closes gap-analysis items "no FK constraints", "cascade config is a no-op", and "rename diffed as drop+add", the way EF Core does.

**FOREIGN KEY constraints** — relationships were ORM-only; no `REFERENCES`/`FOREIGN KEY` was ever emitted, so the database enforced nothing. Now every `belongsTo` column gets a FK constraint (EF always creates FK constraints for relationships):
- **SQLite:** inline `CONSTRAINT fk_<table>_<col> FOREIGN KEY (...) REFERENCES parent(pk) ON DELETE …` in `CREATE TABLE` (SQLite has no `ADD CONSTRAINT`); the connection now enables **`PRAGMA foreign_keys = ON`** so constraints are enforced (`MR_SQLITE_FOREIGN_KEYS=off` opts out). The SQLite table rebuild in `syncTable` preserves FKs. New `belongsTo` columns added via `addColumn` get an inline `REFERENCES` when nullable/defaulted.
- **MySQL/Postgres:** `ALTER TABLE … ADD CONSTRAINT … FOREIGN KEY` is issued **after** the table — immediately if the referenced table exists, otherwise **deferred** and flushed by the new **`schema.finalize()`**, which the CLI calls after each migration's `up()`/`down()`. Table creation order and cycles therefore never matter; a still-missing referenced table is reported as a clear model error.
- **ON DELETE follows the model** (EF `OnDelete(DeleteBehavior.*)`): `CASCADE` by default; **`stopCascadeOnDelete()` is now honored** → `SET NULL` (nullable) / `RESTRICT` (required); new **`.onDelete('cascade'|'restrict'|'setNull'|'noAction')`** for explicit control.
- New **`.excludeForeignKeyFromMigrations()`** (EF 11): keep the relationship in the ORM but emit no DB constraint (legacy DBs, data-sync).
- An **index is created on every FK column** (SQLite/Postgres; MySQL auto-indexes FKs), as EF does.
- New `schema.addForeignKey(fk)` / `schema.dropForeignKey(fk)` (MySQL/Postgres) for hand-written migrations — e.g. to add constraints to tables created before this release (the snapshot does not record constraints, so existing tables are not retrofitted automatically; write a migration calling `addForeignKey`).

**Rename advisories (EF parity, not auto-rename)** — a renamed column was diffed as `dropColumn` + `addColumn`, which **destroys the column's data** on apply. EF Core's differ deliberately does *not* auto-detect renames (it cannot tell a rename from an unrelated drop+add — guessing wrong moves data under the wrong name) and tells you to review and change the scaffold to `RenameColumn`. MasterRecord now matches EF: drop+add is still emitted, but when exactly one removed and one added column share an identical definition, the generated migration carries a **`// POSSIBLE RENAME`** advisory with the exact `await this.renameColumn({...})` call to swap in, and `add-migration` prints a warning. Ambiguous cases get no advisory. New `schema.renameTable({tableName,newName})`; `renameColumn` now validates its spec.

New tests: `test/foreign-key-constraints.test.js` (SQLite inline FK + ON DELETE variants incl. `onDelete`/`stopCascadeOnDelete`/`excludeForeignKeyFromMigrations`; MySQL/PG `ADD CONSTRAINT` SQL; end-to-end SQLite enforcement: pragma on, orphan insert rejected, CASCADE delete, FK index; `finalize()` error on a missing referenced table) and `test/migration-rename-detection.test.js` (advisory emitted with drop+add intact; none when ambiguous or when definitions differ). Full suite green (0 fail, 333 pass, 20 gated skipped); 0 lint errors.

## v1.6.0 — optimistic concurrency (EF concurrency tokens) + explicit transactions

Closes the last **silent lost-write** class identified in `docs/EF_CORE_GAP_ANALYSIS.md` (#1 and #2), implemented the way Entity Framework Core does.

**Optimistic concurrency**
- `db.field().concurrencyToken()` — the column's **original** (as-loaded) value is added to every UPDATE/DELETE `WHERE` (EF `IsConcurrencyToken`). You rotate the value when you change the row.
- `db.rowVersion()` — an ORM-managed integer token bumped **atomically** in the same statement (`SET v = v + 1 … WHERE v = <original>`), mirrored onto the entity and re-snapshotted as the new original after a successful save. Portable across SQLite/MySQL/PostgreSQL (EF `IsRowVersion`, application-managed).
- **Rows-affected is now always checked** on UPDATE and DELETE (previously never): a row that was concurrently modified (token mismatch) or deleted affects 0 rows → `saveChanges()` rolls the batch back and throws **`ConcurrencyError`** (EF `DbUpdateConcurrencyException`; `err.entries` = conflicting entities, `err.code = 'MR_CONCURRENCY_CONFLICT'`). Before, such saves returned `true` and silently overwrote or no-op'd.
- Entities now carry **original values** (`__originalValues`, non-enumerable) captured at load / after insert / after save; `reload()` resets them (EF `Reload()`), which is what makes "reload and retry" resolution work. `reload()` also no longer leaves a duplicate tracked instance behind.
- Engines expose `affectedRows(result)` (SQLite `changes`, mysql2 `affectedRows` — mysql2 connects with `FOUND_ROWS`, so this is rows *matched*, as required; pg `rowCount`). Bulk deletes check total rows affected; entities with tokens are deleted per-row.
- New module `errors.js` (`ConcurrencyError`), also re-exported from `context.js`.

**Explicit transactions**
- `ctx.transaction(async tx => { … })` — begin → run → commit, rollback + rethrow on error (recommended form).
- `ctx.beginTransaction()` / `ctx.commit()` / `ctx.rollback()` (+ `commitTransaction`/`rollbackTransaction` aliases), `ctx.inTransaction`.
- `ctx.createSavepoint(name)` / `rollbackToSavepoint(name)` / `releaseSavepoint(name)` (names validated as identifiers).
- Inside a user transaction, each `saveChanges()` is protected by a **savepoint** and does not commit by itself; a failed save leaves the outer transaction usable (EF semantics). Nested `beginTransaction()` is rejected.
- The engine save queue is now an explicit async mutex (`_withEngineLock`); a transaction holds it for its duration so another unit of work on the same pooled connection waits instead of interleaving statements into the transaction.

**Internals:** per-entity UPDATEs (the engines' "bulk" update was already a per-row loop) so each statement carries its own tokens and rows-affected check. Docs: new "Optimistic concurrency" and "Transactions" sections in `docs/CHANGE_TRACKING_AND_CONTEXT_LIFETIME.md`.

New tests: `test/optimistic-concurrency.test.js` (rowVersion bump/mirror, conflict → `ConcurrencyError` + no overwrite + reload-and-retry, app-managed token, rows-affected on update/delete of a vanished row, batch rollback on conflict) and `test/transactions-api.test.js` (transaction(fn) commit/rollback, manual begin/commit/rollback, nested rejection + savepoints, failed save inside tx keeps tx usable, lock serializes a sibling save). Full suite green (0 fail, 326 pass, 20 gated skipped); 0 lint errors.

## v1.5.17 — connections stay warm across close/reopen (ADO.NET-style pooling; no reconnect churn)

`close()` physically closed a pooled connection the moment its refcount reached zero. So a request-scoped context (or a background job that builds a scope per run and disposes it) reconnected on every cycle whenever it was the sole holder — the exact churn that scoping was supposed to avoid.

EF/ADO.NET doesn't do this: disposing a `DbContext` returns its connection to the pool **kept physically open and idle**, and the next context reuses it warm. MasterRecord's `_pools` now behaves the same:

- At refcount zero the connection is **kept open and idle** (not closed). The next context that needs the same database reuses the warm connection with no reconnect. Verified: `close()` then `new Ctx()` yields the *same* engine instance.
- A background **reaper** physically closes connections idle longer than `MR_POOL_IDLE_MS` (default `60000`), so idle connections are reclaimed, not leaked. The reaper timer is `unref()`-ed and never keeps the process alive; `closeAll()` stops it.
- **`MR_POOL_IDLE_MS=0`** opts out — the old behavior (close immediately at refcount zero).

This makes per-request contexts and per-run background scopes genuinely cheap: `new AppContext()` allocates a tracking map and points at the already-open connection; `close()` returns it to the pool warm.

New tests: `test/pool-idle-retention.test.js` — a closed connection is reused warm (no reconnect); the reaper closes a connection idle past the timeout; `MR_POOL_IDLE_MS=0` closes immediately. Full suite green (0 fail, 315 pass, 20 gated skipped); 0 lint errors.

## v1.5.16 — context pooling (EF's AddDbContextPool) + reset(); change-tracking/lifetime docs

Completes the EF-faithful context-lifetime story so request-scoped contexts are affordable even with many contexts registered.

- **`ContextPool`** (EF Core's `AddDbContextPool`): a bounded pool of context instances kept **with their connections warm**. `acquire()` rents an exclusive, reset instance; `release(ctx)` resets it and returns it; `use(fn)` does acquire→run→release (releasing even on error); `drain()` closes idle instances at shutdown. Each request still gets its own instance (no cross-request sharing), but you pay connection/setup cost once instead of per request. Exported as `masterrecord.ContextPool` and `masterrecord/ContextPool`.
- **`context.reset()`**: the "return to pool" primitive — detaches all tracked entities, clears the dirty index and the query cache, but **keeps the connection open** (distinct from `close()`, which also tears down the connection). This is what lets a pooled instance behave like a fresh per-request context.

**Docs:** new **`docs/CHANGE_TRACKING_AND_CONTEXT_LIFETIME.md`** documents the whole model shipped across 1.5.9–1.5.16 — how tracking works, `asNoTracking()`/`asTracking()`, `setQueryTrackingBehavior()`, `clearChangeTracker()`/`detach()`, `reset()`/`close()`, `ContextPool`, why singleton contexts are unsafe, and a 1:1 mapping to Entity Framework Core. The readme's Best Practices now leads with context scoping.

New tests: `test/context-pool-and-reset.test.js` — `reset()` clears the unit of work but keeps the connection usable; the pool lends a reset instance and returns it (writes persist across rentals; a new rental starts empty); `use()` releases even when the body throws. Full suite green (0 fail, 312 pass, 20 gated skipped); 0 lint errors.

## v1.5.15 — close() releases the change tracker (EF Dispose parity for request-scoped contexts)

EF Core's bounded-memory model is a short-lived, request-scoped `DbContext` that is **disposed** per unit of work — disposal releases the whole `ChangeTracker`. masterrecord's `close()` did everything *except* that: it dropped the live-context registration and the connection-pool ref, but left the tracked-entity map and dirty index populated, so a scoped context only freed its entities when the context object itself was GC'd.

`close()` now calls `__clearTracked()` first — detaching every tracked entity and clearing the dirty index — so a request-scoped context frees all its entities immediately on close. This makes request-scoped contexts the clean, EF-faithful bounded-memory answer: `new AppContext()` per request → work → `await ctx.close()`.

No new API; behavior only. Full suite green (0 fail, 309 pass, 20 gated skipped); 0 lint errors.

## v1.5.14 — context-level query tracking behavior (EF's QueryTrackingBehavior) + asTracking()

The remaining memory issue: on a long-lived/singleton context, tracked entities are held with **strong references** for the life of the context, so read-only queries that track their results grow the tracked set without bound. `asNoTracking()` (1.5.13) bounds it only per call site.

This is exactly EF Core's situation, so this release adds EF's context-level control:
- **`context.setQueryTrackingBehavior('no-track')`** — the default tracking behavior for the whole context (EF's `ChangeTracker.QueryTrackingBehavior = NoTracking`). All queries become no-tracking by default — a read-heavy context then retains nothing from reads — and you opt back in per query with...
- **`query.asTracking()`** (EF's `AsTracking()`) — track this query's results despite a no-track default, for the queries whose entities you modify and save.

Together with `asNoTracking()` and `clearChangeTracker()` (EF's `ChangeTracker.Clear()`), this is EF's full toolkit for bounding tracking.

**Honest note on memory (this matters):** EF Core does **not** hold tracked entities weakly — it uses strong references, and its memory bound is **context lifetime**: the `DbContext` is meant to be short-lived (scoped per request) and disposed, releasing the whole change tracker. masterrecord follows the same model. So the definitive fix for unbounded growth is a **request-scoped context**. If a context must be long-lived, set `setQueryTrackingBehavior('no-track')` and use `asTracking()` on write paths. (A `WeakRef`-based identity map would bound a long-lived context transparently, but that is a deliberate departure from EF's design, not what EF does — so it is not adopted here.)

New tests in `test/no-tracking-and-dirty-index.test.js`: a `no-track` default retains nothing while `asTracking()` still tracks and persists; the setter validates its argument. Full suite green (0 fail, 309 pass, 20 gated skipped); 0 lint errors.

## v1.5.13 — EF-Core-style change tracking: O(changes) saves (dirty index) + asNoTracking()

Fixing the write loss in 1.5.12 exposed two costs of correct retention in a long-lived context — unbounded memory and O(total-tracked) saves. Both are addressed the way EF Core does.

**1. Dirty index (EF's `StateManager`) — a flush is O(changes), not O(total tracked).** The context keeps a `__dirtyEntities` set: the subset of tracked entities that are insert/modified/delete. Entities enter it the instant a setter / `add()` / `remove()` / `delete()` / `attach()` makes them dirty (all funnel through a new `__markDirty()`), and leave it when flushed or detached. `saveChanges()` now reads **only** this set, so an empty save is O(1) and a flush is O(changes) even with tens of thousands of clean rows tracked. Belt-and-suspenders for completeness: `__track()` also enqueues any entity that is already dirty when tracked, so no dirty entity can ever be tracked yet missed by the change set.

**2. `asNoTracking()` (EF's `AsNoTracking`) — read-only queries retain nothing.** `db.Model.asNoTracking().toList()` returns entities without entering them into the change tracker, so a read-heavy endpoint that lists a whole table no longer grows the tracked set. Mutating a no-tracking entity does not enqueue a write (it is detached), matching EF. This is the fix for the memory growth a process-lifetime singleton context accumulated from read-only `.toList()` calls.

**Guidance (also EF's):** a context is a unit of work — prefer a **short-lived, request-scoped** context (EF disposes the DbContext per request). For read-only work on a shared/long-lived context, use `asNoTracking()`. `clearChangeTracker()` remains, but it drops pending changes, so it is not safe as a per-request mitigation on a shared context — scope the context or use `asNoTracking()` instead.

New tests: `test/no-tracking-and-dirty-index.test.js` — asNoTracking retains nothing and its mutations don't persist; a normal query tracks and its edits persist; a save over 2000 tracked rows with 3 dirty puts exactly 3 in the change set and flushes only those. Full suite green (0 fail, 307 pass, 20 gated skipped); 0 lint errors.

## v1.5.12 — collision-free tracking identity + single source of truth (THE write-loss root cause)

**Bug (silent write loss with monotonic decay — the one behind 1.5.8→1.5.11):** queried entities were assigned a **random `__ID` in `[1, 100000]`** (`entityTrackerModel.buildObject`). Added entities used a collision-free sequential id, but read-only `.toList()` results used random ones. In a long-lived, read-heavy singleton context the tracked set grows toward tens of thousands, and by the birthday paradox a new entity's random `__ID` increasingly collides with one already in the identity map. `__track()` dedups by id (`if (!map.has(id))`), so the colliding entity was **never added to the tracked set** — `changeSet` never saw it, its INSERT/UPDATE was never issued, and `saveChanges()` still returned `true`. This is exactly why the library **passed in isolation** (small set, no collisions) but **decayed over a server's lifetime** (22/22 fresh → 16/22 → 14/22 as the set filled), with no exception, no rollback, and nothing between the SELECT and the missing UPDATE in the SQL log. Proven: 3000 queried rows → 52 dropped by collision, and a dropped entity's write is lost.

**Fix:**
1. **Collision-free identity** — `buildObject` no longer assigns a random id; every entity (queried or added) gets a process-unique sequential id in `__track`. No collisions, so no entity is ever silently dropped from tracking.
2. **Single source of truth** — the identity map (`__ID → entity`) is now the sole registry; `__trackedEntities` is a **derived read-only view** over it (`get __trackedEntities()`), so the list and the map can never desynchronise. `__track`/`__untrack`/`__clearTracked`/`attach` mutate only the map. This structurally guarantees the invariant "the tracked list and the map are the same set at all times," and `changeSet` iterates the map directly (no O(N) list materialization for read-heavy contexts).

**Also:** relaxed `engines.node` from `>=22.12.0` back to `>=20.0.0`. The `better-sqlite3` dependency range already allows 12.x (Node-20 compatible), so the hard 22.12 floor only produced spurious `EBADENGINE` warnings on Node 20; the library code runs on Node 20+.

New tests: `test/tracking-identity-unique.test.js` — 3000 queried entities get unique ids with zero collisions and the derived list equals the map; and 40 load→mutate→save cycles against a large tracked set lose zero writes (no decay). Full suite green (0 fail, 304 pass, 20 gated skipped); 0 lint errors.

## v1.5.11 — deletes are released after commit (fix 1.5.10 "zombie delete" latch); lifecycle reconciliation centralized

**Regression fixed (introduced in 1.5.10):** 1.5.10 released a flushed entity only if its state was back to `'track'`. Inserts and updates are reset to `'track'` by the batch processors, but a **delete stays in state `'delete'`** after `_processBatchDeletes`, so it failed the release check and was **never untracked**. Each deleted entity then became a permanent "zombie" in the change set: every later `saveChanges()` re-included it and **re-issued its DELETE** (hundreds of redundant deletes), the cross-context "unsaved changes" warning fired forever and grew, and — because the unit of work was permanently non-empty and stuck — **real writes stopped persisting after a round or two** (an admin block/unblock UPDATE and session revocation both silently failed). No exception, no rollback.

**Root cause (design):** entity-lifecycle transitions were **scattered** across three batch processors plus a release filter, and the delete path had no reset — an asymmetry that made the gap inevitable.

**Fix (Unit-of-Work reconciliation, one place, one rule):** `saveChanges()` now captures each committed entity's mutation **generation** at flush time and, after the transaction commits, runs a single `_reconcileFlushed()` step with one uniform rule for insert/update/delete:
- **re-mutated in flight** (generation changed) → leave it in its new pending state so the next save persists it;
- **otherwise committed cleanly** → insert/modified reset to `'track'` then **detached**; delete **detached** (the row is gone).

The per-processor state resets were removed, so there is no longer any state-specific branch that can strand an entity. This also fixes the falsy-`__state` edge and corrects the stale `__untrack` doc comment.

New tests: `test/delete-release-no-zombie.test.js` — a committed delete is detached (no replay); repeated update-then-delete does not latch (UPDATEs keep persisting); a mixed insert+update+delete change set reconciles all three. Full suite green (0 fail, 302 pass, 20 gated skipped); 0 lint errors.

## v1.5.10 — saveChanges() is a proper unit of work: commits only its change set (real shared-context lost-write fix)

**Bug (silent lost write, 60–75% under load):** `saveChanges()` snapshotted the **entire tracked-entity list**, and after writing untracked **all of it**. On a shared/singleton context (one instance serving many requests) this is corrupting, because queried rows are auto-tracked and read-only `.toList()` handlers leave thousands of clean entities tracked forever. So one caller's `saveChanges()` — **even an empty one with nothing dirty** — snapshotted and untracked another in-flight caller's freshly loaded/mutated row, and that caller's own `saveChanges()` then found nothing tracked and **issued no UPDATE while resolving `true`**. Frequency scaled with the size of the shared list (~43k tracked entities → 60–75% loss; ~4 entities → never). The 1.5.9 `__untrack` guard didn't catch it: the interfering save evaluated the victim's state before the pending mutation, and an empty save still snapshotted/untracked everything. Emitted no SQL of its own, so nothing appeared in the log between the SELECT and the missing UPDATE.

**Fix (unit-of-work model, like EF Core / Hibernate):**
- `saveChanges()` now builds a **change set of only the dirty entities** (insert/modified/delete) and commits **just that**. It never snapshots, processes, or untracks the rest of the tracked list. **An empty save is a true no-op** that touches no other unit of work's entities.
- It **releases only the rows it actually wrote**, and only those; unrelated tracked (clean) entities are left alone.
- Every setter bumps a per-entity **mutation version**; the version is captured before the async write and the post-write reset **skips any entity re-mutated in flight**, so a mutation that lands during the write stays dirty and its UPDATE still fires (no clobber).
- On failure the change set is **left tracked and dirty** (the caller gets the rejection) — never silently dropped.
- This upholds the invariant: *an entity tracked and dirty when `saveChanges()` is called is always written or the call rejects; it never resolves `true` leaving the entity unwritten.*

**New — lifetime control for long-lived contexts:** `context.clearChangeTracker()` (detach all, à la `session.clear()` / `ChangeTracker.Clear()`) and `context.detach(entity)`. Because saves no longer sweep the whole list, a reused/singleton context's read-only query results stay tracked — call `clearChangeTracker()` after read-only work to keep the tracked set bounded.

**Strongly recommended:** scope a context **per request/unit of work**, not as a process singleton. This fix removes the silent lost write and the cross-caller corruption, but a context is a unit of work; a scoped/transient context per request is the robust pattern and avoids the tracked-set growth entirely.

New/expanded tests in `test/shared-context-untrack-preserves-dirty.test.js`: an empty save drops nothing; a save commits only its change set and leaves unrelated tracked rows alone; a mutation during the async write still persists. Full suite green (0 fail, 299 pass, 20 gated skipped); 0 lint errors.

## v1.5.9 — saveChanges() no longer sweeps away a concurrently-mutated entity (shared/singleton context lost write)

**Bug (silent lost write on a shared context):** queried rows are auto-tracked into the context's tracked-entity list, and `saveChanges()` snapshots that whole list, writes the dirty rows, and `__untrack()`s the entire snapshot. When one context instance is shared across concurrent units of work (e.g. a **singleton context** serving many requests), request A's save snapshots a row that request B loaded (clean), B mutates it while A's save is in flight, and A then untracks the snapshot — removing B's now-dirty row from tracking. B's own `saveChanges()` then finds it untracked and **silently issues no UPDATE**. The batch wasn't empty, so the "no tracked entities" warning never fired and the handler returned success (observed as an admin plan change round-tripping back to `free`, and other vanished updates).

**Fix:** `__untrack()` now drops only **clean** (`'track'`) entities. An entity that is still dirty (insert/modified/delete) at untrack time was not written by this save — it became dirty after the snapshot — so it is preserved and its pending write still lands. Clean entities are still released, so the tracked list doesn't grow unbounded. In the normal per-request context the whole batch is clean at this point, so behavior is unchanged. New test: `test/shared-context-untrack-preserves-dirty.test.js`.

**Strongly recommended:** scope a context **per request/unit of work**, not as a singleton. This fix removes the silent lost-write, but a context is a unit of work — sharing one instance across concurrent requests still risks cross-request transaction conflation (one request's save can commit/roll back another's pending rows). Use a scoped/transient context per request.

Full suite green (0 fail, 298 pass, 20 gated skipped); 0 lint errors.

## v1.5.8 — falsy defaults (0/false/'') apply on insert; MySQL syncTable quotes reserved words

**Bug 1 — falsy defaults were dropped (regression surfaced by 1.5.7, latent long before).** `insertManager.validateEntity` applied a column's default with `if (currentEntity.default)` — a **truthiness** test — so `.default(0)`, `.default(false)`, and `.default('')` were silently skipped. This was masked until 1.5.7 because an unset field read as its definition *function* (truthy, non-null), so the required-field check passed anyway. Once 1.5.7 made unset fields correctly read as `undefined`, a `.notNullable().default(0)` column (e.g. a `blocked` flag) failed insert validation with *"… is a required Field"* — broadly breaking registration/insert across every model with a falsy-defaulted NOT NULL column. **Fix:** apply the default whenever it is not `undefined`/`null` (not on truthiness), writing it into both the clean model (inserted) and the raw model (read by the required-field check). Genuinely required fields with no default are still enforced. New test: `test/falsy-default-applied.test.js`.

**Bug 2 — MySQL `syncTable` didn't quote identifiers.** The MySQL branch built its inline `ALTER TABLE <t> MODIFY COLUMN <c> …` **without backticks**, so a column named after a reserved word (`key`, `order`, `group`, …) blew up with a SQL syntax error while `syncTable` reconciled its nullability/default. `createTable`, `addColumn` (via the query builder) and the Postgres branch all quote — this inline path was the outlier. **Fix:** backtick-quote the table and column. New test: `test/mysql-synctable-quotes-identifiers.test.js`.

Full suite green (0 fail, 296 pass, 20 gated skipped); 0 lint errors.

## v1.5.7 — unset fields no longer read as their definition function

**Bug (a missing-value check that never fires):** entity fields are declared as methods (`apiKey(db){ db.string(); }`). On a constructed entity (`new Model()` → `add()` → INSERT) any field the caller never set still resolved to that **method** — a truthy function — so a guard like `if (!row.apiKey)` silently never fired (`typeof row.apiKey === 'function'`, not `undefined`). Queried rows were already correct (built from the DB row, not the class prototype); the trap was only on entities you build.

**Fix:** `add()` blanks unset function-valued fields (a plain own-property write — the full accessor install can't run pre-INSERT), and `attachTrackingTo()` (run after INSERT) treats a function value as "unset" and backs it with `undefined`. So an unset field reads as `undefined`/`null` — and `!entity.field` behaves — after `add()`, after INSERT, and when queried. Relationship navigation properties are untouched. New test: `test/unset-field-not-function.test.js` pins all three paths (add / insert / query) plus that setting a previously-unset field still persists. Full suite green (0 fail, 293 pass, 20 gated skipped); 0 lint errors.

## v1.5.6 — re-bundle docs after clearing an npm-scanner false-positive

1.5.5 shipped without the `docs/` folder or `CHANGES.md` — npm's publish-time malware scanner returned `403 forbidden by security policy` on a documentation string: the literal SQL-injection **example** `'10; DROP TABLE users'` (in `readme.md` and `docs/SECURITY.md`), whose executable `; DROP TABLE users` shape reads as an attack payload even though it documents input the ORM *rejects*. That string is neutralized, and a sweep of every markdown file (SQL payloads, shell/command injection, XSS, obfuscation, secrets, path traversal) found no other matches — so this release **re-includes the full `docs/` folder and `CHANGES.md`** in the tarball. Packaging only; runtime unchanged from 1.5.5.

## v1.5.5 — three shared-connection concurrency bugs: cross-instance saves, poisoned empty cache, dropped post-insert edits

Three related bugs that surface under concurrency on a shared connection.

**1. `saveChanges()` now serializes across context INSTANCES, not just calls on one instance.** 1.5.4 serialized overlapping saves via a *per-instance* promise queue. But every context instance built from the same pooled connection reuses ONE engine object with a single transaction client (`this._SQLEngine = cached.engine`), and `startTransaction()` skips `BEGIN` when one is already open — so two `saveChanges()` calls from *different* instances still rode the same `BEGIN..COMMIT`, and the loser of a unique-index race rolled back the winner's rows. The queue now lives on the shared **engine**, so every instance that shares a connection takes turns. (SQLite opens its own engine per pooled connection, so this is naturally per-connection.)

**2. The query cache no longer serves a poisoned empty result.** `toList()` cached `[]` (an empty array is truthy, so the old `&& result` guard stored it). A "no rows yet" read filled the cache with the pre-commit empty; the moment a concurrent writer inserted the matching row that cached `[]` was stale, yet the writer's `invalidateTable` only clears its OWN instance's cache — so the reader kept serving empty (the "claimed idempotency key reads back empty" bug). Empty result sets are no longer cached, so a not-found lookup always re-checks the database. `first()` already returned `null` (never cached).

**3. A just-inserted entity's later edits are no longer silently dropped.** A user's `new Model()` passed to `add()` has ordinary own-property fields, not the change-tracking accessors a *queried* entity has. After INSERT the entity kept its id and flipped to the clean `'track'` state, but a later `row.name = 'x'` was a plain property write that never marked it `'modified'` — so the edit vanished on the next `saveChanges()` (the workaround was to re-read the row by id). Inserted entities are now run through `EntityTrackerModel.attachTrackingTo()`, which installs the same accessors a queried entity has (via a per-entity backing layer spliced into the prototype chain, so lifecycle-hook methods stay reachable). The accessor definition is factored into a shared `_defineTrackedColumn()` used by both `build()` (query entities) and the new attach path, so behavior is identical.

**Also fixed:** `test/concurrent-savechanges.test.js` (added in 1.5.4) never set the `master`/`NODE_ENV` env var, so it threw `ConfigurationError` under a plain `npm test` — the suite was red at 1.5.4 HEAD. It now selects its fixture environment.

New tests: `test/shared-connection-concurrency.test.js` — overlapping saves across two instances sharing a connection all persist; an empty cached `toList()` is not poisoned when another instance inserts the row; editing a just-inserted entity persists as an UPDATE. Full suite green (0 fail, 292 pass, 20 gated skipped); 0 lint errors.

## v1.5.4 — concurrent `saveChanges()` calls no longer cross-wire one another's transactions

**Bug (production data loss under concurrency):** each engine holds a single transaction client (`_txnClient` on Postgres/MySQL; the shared connection on SQLite), and `startTransaction()` returns early when one is already open. Two `saveChanges()` calls overlapping in time therefore rode the **same** BEGIN..COMMIT:

- whichever call finished first issued COMMIT (or ROLLBACK) for **both** batches;
- the other call's remaining statements then ran with no transaction at all, autocommitting on random pooled connections;
- when the shared transaction aborted, rows the first caller had already "saved" — and whose generated ids later child rows referenced — were rolled back. Observed in production as vanished parent rows with orphaned children pointing at their ids (the id sequence shows the gap).

**Fix:** `saveChanges()` now serializes through a per-context promise queue — each call becomes `_saveChangesExclusive()`, which runs alone: snapshot the tracked batch, BEGIN, write, COMMIT/ROLLBACK, and untrack **only that batch** (entities `add()`ed while a save is in flight belong to the next queued save and are no longer clobbered by a blanket `__clearTracked()`). A failed save rejects its own caller without poisoning the queue.

**Test:** `test/concurrent-savechanges.test.js` fires interleaved add+save pairs without awaiting and asserts every batch lands exactly once with tracking drained.

## v1.5.2 — `update-database-all` reaches parity with `update-database` (applies ALL pending migrations, records them, reports loudly)

**Bug (the real root of "schema changes silently stop applying"):** the batch command `update-database-all` — the one a deploy/start script calls to migrate every context — never received the "run all pending migrations + track them" fix that the single-context `update-database` got. It:
- applied **only the latest migration file** per context (`mFiles[mFiles.length - 1]`), silently skipping every earlier pending migration;
- **never consulted or wrote the `_masterrecord_migrations` tracking table**, so nothing was recorded and re-runs weren't idempotent;
- printed `✓ Database updated successfully` unconditionally — even when a context **errored** — and always `process.exit(0)`, so a CI/deploy pipeline could not detect a failure.

**Fix (full parity with `update-database`):**
- Runs **every pending migration** in timestamp order (filtered against the tracking table) and **records each** via `__recordMigrationApplied`. A second run is a clean no-op.
- **Loud per-context output** (`✓ <ctx>: applied N migration(s)` / `up to date (N on record)`) plus an end-of-run **summary** listing every context's status and the total applied — so "0 applied across all contexts" and per-context failures no longer look identical to success.
- **Exits non-zero when any context fails** (previously always 0), so deploys/CI catch it. Snapshots are only written for contexts that fully applied without error.
- Keeps the 1.4.6 per-context connection isolation (each context, and each migration's own context, is torn down before the next).

**Also fixed:** a stale test — `drop-column-idempotent.test.js` still asserted MySQL emitted `DROP COLUMN IF EXISTS`, which the 1.5.1 fix correctly removed (that clause is MariaDB-only on MySQL and throws `ER_PARSE_ERROR`; idempotency lives in `schema.dropColumn()`). The test now matches the shipped behavior (backtick-quoted, no `IF EXISTS`), mirroring the SQLite case.

**Upgrade note:** on the first `update-database-all` after upgrading, any migration **not yet in the tracking table** is treated as pending and re-applied. Schema DDL is idempotent (`createTable` checks existence, `addColumn` no-ops on a present column, `dropTable`/Postgres `dropColumn` use `IF EXISTS`), so this is safe for DDL — but if a migration contains a **raw-SQL data backfill**, test the run against a **copied dev database** first (backfills should be written as raw SQL and are not automatically idempotent).

New tests: `test/update-database-multi.test.js` now also spawns the real `update-database-all` CLI and asserts it applies all three migrations (not just the latest), records all three, prints a summary, and is a no-op on the second run. Full suite green (0 fail, 282 pass, 20 gated skipped); 0 lint errors.

## v1.5.1 — DROP COLUMN works on MySQL

**Bug reported (MySQL 8.4):** every drop-column migration failed with
`ER_PARSE_ERROR … near 'IF EXISTS \`public_settings\`'`. The MySQL builder
emitted `ALTER TABLE … DROP COLUMN IF EXISTS …`, but **MySQL has never
supported `IF EXISTS` on DROP COLUMN** — that is MariaDB syntax. The code
carried a comment claiming it arrived in MySQL 8.0.24, which is not the case.

The failure mode was quiet where it mattered: a deploy script that logs and
continues past a failed migration left the column in place, the migration
unrecorded, and the schema silently behind — while the same migration's
`createTable` and data backfill had already run.

**Fix:** the clause is gone from the MySQL DDL, and `schema.dropColumn()` now
emulates it for MySQL the way it already did for SQLite — probe the live schema
and return early when the column is absent, so re-running a migration is still
idempotent. Only Postgres, which genuinely supports it, still emits the clause.
Column-name matching accepts both `name` and `COLUMN_NAME`, so raw
information_schema rows are not mistaken for "already gone".

New test: `test/drop-column-mysql-syntax.test.js` — pins the emitted DDL and
all three schema paths (exists → ALTER, gone → no-op, information_schema
shape). Three of its four cases fail against 1.5.0.

## v1.5.0 — syncTable keeps a column's nullability (Postgres/MySQL)

**Bug reported (Postgres):** every column added to an existing table by
`schema.syncTable()` came out `NOT NULL`, whatever the entity said. An app that
declared `metric(db){ db.string(); }` — optional — got
`"metric" VARCHAR(255) NOT NULL`, and the next insert that left it empty failed
against a constraint nobody wrote. `syncTable` runs on any bootstrap path that
calls `createTable()` for a table that already exists, so this hit real
deployments: the sync added the column before the tracked migration could, and
the migration then skipped it as "already exists".

**What was actually wrong:** when a desired column was missing, `syncTable`
built its spec as `{tableName, name, type}` and dropped the rest of the entity's
definition. `columnMapping()` reads `table.nullable` and treats *missing* as
`false`, so the generated DDL always carried `NOT NULL` — and `unique` and
`default` were silently lost the same way.

**Fix (two parts):**

1. `syncTable` now spreads the whole column definition (`{...col, tableName,
   name}`) into the add, so nullability, uniqueness and defaults survive.
2. Postgres gained the nullability/default reconciliation pass that MySQL and
   SQLite already had. A column made `NOT NULL` by an older sync is now brought
   back in line with its entity (`ALTER COLUMN … DROP NOT NULL`), and a column
   the entity marks required is tightened where the data allows — a failed
   `SET NOT NULL` (existing rows hold nulls) is reported, not fatal, so a
   deploy is never blocked by it.

New test: `test/sync-table-nullable.test.js` — drives `syncTable` against a
recording stub context and pins all four cases (nullable added, required added,
existing constraint dropped, matching column untouched). Two of the four fail
against 1.4.9.

## v1.4.8 — MySQL temporal types map to TEXT too (completes the 1.4.7 cross-engine fix)

**Bug (parallel to 1.4.7):** 1.4.7 fixed Postgres to store temporal types (`time`/`date`/`datetime`/`timestamp`) as `TEXT`, matching SQLite, because masterrecord apps write epoch-millis / ISO strings into those columns via entity hooks (`db.get((v) => v || Date.now())`) — values a native temporal column rejects at INSERT. But **MySQL was left mapping the same types to native `DATETIME`/`TIMESTAMP`/`DATE`/`TIME`**, so an app that ran on SQLite hit the identical failure (`Incorrect datetime value`) the moment it targeted MySQL. The 1.4.7 commit fixed one of the two native-temporal engines; this fixes the other.

**Fix:** MySQL's `typeManager` now resolves all four temporal types to `TEXT`, so **all three engines are interchangeable** for temporal columns. Epoch-millis and ISO strings insert cleanly everywhere.

New test: `test/temporal-types-text-parity.test.js` — asserts SQLite, MySQL, and Postgres all resolve `time`/`date`/`datetime`/`timestamp` to `TEXT`, pinning the cross-engine contract so no single engine can silently diverge again. Full suite green (0 fail, 272 pass, 20 gated skipped); 0 lint errors.

_(The companion 1.4.7 fixes — Postgres temporal → TEXT, and `alterColumn` on Postgres+MySQL accepting the flat `{...columnDef, tableName}` shape that `buildUpObject` produces — are verified intact; SQLite's `alterColumn` goes through the `syncTable` rebuild path and is unaffected.)_

## v1.4.6 — `update-database-all` isolates each context's connection lifecycle

**Bug reported (MySQL wrong-database writes):** running `update-database-all` against MySQL sometimes created tables in the **wrong database** while the migrations were still recorded as applied — forcing a wipe-and-remigrate one process at a time. The single-context `update-database` command, and running each context in its own process, were always safe.

**What was actually wrong in the code:** `update-database-all` runs *every* context inside **one process** that shares the global connection-pool map (`_pools`). Per iteration it opened **two** contexts — `contextInstance` (from `instantiateReadyContext`) **and** the migration's own context (`new migrationProjectFile(ContextCtor)`) — but only ever closed the first, and only at the very end of the whole batch. So open connections **accumulated across all contexts** for the entire run instead of being released between them. That is precisely the condition the safe "one process per context" workaround avoids.

**Fix (per-context isolation):** each context now **tears both of its contexts down at the end of its own iteration**, before the next context is processed — so the shared pool's refcount reaches zero and the connection is fully released between contexts, making the batch run behave like the known-good one-process-per-context approach. This also fixes a straight **connection-pool leak**: the migration's own context was never closed on any path.

**Honest scope note:** this is distinct from the v1.4.4 fix (that was Postgres **wrong-schema**, caused by `search_path` missing from the pool key). For MySQL the pool key already includes the database, so I could **not** reproduce the exact wrong-database line by static analysis alone. What I *did* find and fix is the concrete structural defect — cross-context connection accumulation + a never-closed migration context — that plausibly enables the reported symptom. Please re-verify `update-database-all` against fresh MySQL databases on 1.4.6; if it still misroutes, send the two context env configs that collide and I'll pin down the remaining path.

Full suite green (0 fail, 271 pass, 20 gated skipped); 0 lint errors.

## v1.4.5 — `dropTable` is idempotent (`DROP TABLE IF EXISTS`) on every engine

**Bug (fresh-install migration failure):** SQLite and MySQL emitted a bare `DROP TABLE <name>` (Postgres already used `IF EXISTS`). So a migration that drops a legacy table — one that only ever existed on older installs — **failed hard on a fresh database** ("no such table" / "Unknown table"). This was inconsistent with the framework's other idempotent DDL: `createTable` already emits `IF NOT EXISTS` and `dropColumn` already skips if the column is gone.

**Fix:** all three migration builders now emit **`DROP TABLE IF EXISTS`**, so dropping a table that isn't there is a clean no-op — a `dropTable(...)` migration replays safely on a brand-new database. (This is the standard reason `RemoveBackstageTables`-style migrations broke on fresh DBs.)

New test: `test/droptable-if-exists.test.js` — SQL-shape for all three engines includes `IF EXISTS`, plus an end-to-end SQLite check that dropping a never-existed table (and re-dropping a real one) does not throw. Full suite green (0 fail, 271 pass, 20 gated skipped); 0 lint errors.

## v1.4.4 — connection-pool cache key now accounts for the Postgres schema

**Bug (wrong-schema writes):** the connection-pool cache key (`_poolKey`) keyed a Postgres pool by `type:user@host:port/database` only — it **omitted the schema / `search_path`**. But `search_path` is a **per-connection** setting. So two contexts pointed at the **same database but different schemas** produced the **same** key and shared a single pooled connection: the second context reused the first's connection (whose `search_path` was already set) and its `CREATE TABLE` / queries **landed in the wrong schema**. This surfaced as `update-database-all` creating tables in the wrong schemas across contexts (a cross-context connection-pool bug).

**Fix:** `_poolKey` now folds the **resolved `search_path`** into the key for Postgres, so different-schema contexts get their own pool (with the correct `search_path`) while same-schema contexts still share one. A `schema` and an equivalent `searchPath` resolve to the same value, so they correctly share a pool. MySQL/SQLite are unaffected — MySQL's "database" *is* its schema and is already in the key; SQLite has no schemas.

New test: `test/pool-key-schema.test.js` — different schemas → different keys (no wrong-schema sharing), same schema → same key, `schema`≡`searchPath` equivalence, no-schema keys carry no schema segment, different databases stay separated, and MySQL/SQLite keys are unchanged. Full suite green (0 fail, 269 pass, 20 gated skipped); 0 lint errors.

## v1.4.3 — loud guard against cross-context silent data loss

**Bug (silent data loss):** change tracking is per-context-instance. If you load or mutate an entity via context **A** and then call `saveChanges()` on a **different** context instance **B**, `B` silently wrote **zero rows** — no error, no warning — because `A` owns that entity's change tracking. This is the #1 cause of *"saveChanges() succeeded but nothing was written."*

**Fix (loud failure, no silent no-op):**
- A **global, leak-safe registry** of live context instances (`WeakRef`s + a `FinalizationRegistry`; contexts are removed on `close()` and auto-pruned on GC — it never keeps a context alive) lets `saveChanges()` see entities tracked by *other* instances. When any have **unsaved changes**, it now warns **loudly**, naming them and how to fix it: *"saveChanges() on '<ctx>' will NOT persist N entities with unsaved changes that are tracked by a DIFFERENT context instance: User#1 … Fix: call saveChanges() on the context that loaded them, use entity.save(), or re-track them here with context.attach(entity)."* Freshly loaded (unmutated) entities are in the clean `track` state and never trip this, so read-heavy multi-context usage stays quiet.
- **`context.attach(entity)`** now **detaches** the entity from its previous context before re-homing it here (an entity is tracked by exactly one context) — so an intentional cross-context save via `attach()` works *and* stops the warning.
- Suppressible with `MASTERRECORD_SILENCE_CROSS_CONTEXT=1` for apps that intentionally run multiple concurrent contexts with independent pending changes.

We deliberately do **not** warn on close-with-unsaved-changes: the framework can't distinguish "forgot to save" from "deliberately abandoned these changes" (a legitimate load-mutate-abandon flow), so that would false-positive. The mistake is caught precisely at `saveChanges()`, where you clearly *did* expect a write.

New test: `test/cross-context-tracking.test.js` — reproduces the exact bug (mutate via A, `saveChanges()` on B → warns AND writes nothing), verifies `attach()` re-homes and persists (and stops warning), same-context save is silent, plain single-context usage never warns, and the suppression flag works. Full suite green (0 fail, 263 pass, 20 gated skipped); 0 lint errors; 0 vulnerabilities.

## v1.4.2 — `add-migration` no longer emits malformed no-op column statements

**Bug:** when the schema diff couldn't resolve a real column definition, the migration generator baked lines like `await this.addColumn({"tableName":"X"})` — a column statement with **no column name**. These do nothing at apply time (the runtime `addColumn`/`dropColumn` already throw loudly on such incomplete operands) and just clutter the generated file; 31 of them appeared across five generated migrations and had to be stripped by hand.

**Fix (defense in depth):**
- `migrationTemplate.js` — `addColumn`/`dropColumn` now refuse to emit a statement for a spec without a `name` (a column statement needs a name to be valid DDL). This is the definitive guard: no matter what the upstream diff produces, a malformed `{"tableName":"X"}`-only no-op can never be written.
- `migrations.js` `#findDeletedColumns` — now mirrors `#findNewColumns`' `typeof === "object"` guard, so metadata keys like `__name` (a plain string) can never enter the column diff as phantom entries. This also prevents such phantoms from making `hasChanges()` spuriously true (which would generate an otherwise-empty migration).

New test: `test/migration-no-malformed-column.test.js` — template-level (a nameless/blank spec emits nothing; a well-formed spec still emits) plus an end-to-end assertion that a real generated migration never contains an `addColumn`/`dropColumn` call lacking a `"name"`. Full suite green (0 fail, 258 pass, 20 gated-integration skipped offline); 0 lint errors.

**Dependencies & runtime.** Bumped all dependencies to their latest (`commander@15`, `better-sqlite3@13`, `pg@8.22`, `mysql2@3.23`, `glob@13.0.6`); these require Node ≥22, so the minimum engine is now **Node 22.12+** (Node 20 is end-of-life). Removed the `app-root-path` dependency — the app-root resolution is now a small built-in helper in `context.js` (walks up to the nearest `package.json`), trimming the dependency tree. `npm audit`: 0 vulnerabilities.

## v1.4.1 — loud failure on missing tables + CLI ergonomics

Three framework findings surfaced while deploying a multi-context app from a SQLite dev database to MySQL.

**No more silent schema drift (the big one).** The framework has **no** runtime table auto-creation — every `createTable` path is migration-driven and both engines already emit `CREATE TABLE IF NOT EXISTS`. What made drift *silent* was that the query methods (`all` / `get` / `getCount`) **swallowed SQL errors and returned `null` / `[]`** on all three engines. So a query against a not-yet-migrated table looked like "no rows": an app built against a SQLite dev database appeared to work, then structurally broke the moment it pointed at MySQL/Postgres — with no warning, because the failure was being eaten.
- Query errors are **no longer swallowed**. A missing table now throws a loud, actionable error naming the table on **every** engine: *"masterrecord: table 'X' does not exist. If this is a new entity, generate and run a migration (npx masterrecord add-migration … && npx masterrecord update-database …)."* (`Tools.missingTableName` / `Tools.missingTableError` recognize the SQLite, MySQL `ER_NO_SUCH_TABLE`, and Postgres `42P01` signatures.) Any other query error is also re-thrown instead of returning a misleading empty result. Empty-but-existing tables still return `[]` / `null` exactly as before — only genuine errors surface.
- The correct EF-style fix for a migration-less context remains: generate real `Init` migrations (`enable-migrations` + `add-migration`). This change makes the *need* for that impossible to miss instead of letting it hide until production.

**`ensure-database` no longer requires a migration file.** The command's job is to make the database exist, but it exited with *"Cannot read or find migration file"* before it ever tried — so a brand-new context couldn't be bootstrapped until a migration had been authored. It now falls back to the `schema` layer directly (whose `createDatabase()` is the same method the migration class inherits) when no migration is present. SQLite is a safe no-op (the file is created on open); MySQL/Postgres create the database from the context config.

**Friendlier "dependencies not installed" error.** Loading a context/migration file that does `import masterrecord from 'masterrecord'` in a checkout with no `node_modules` threw a cryptic `ERR_MODULE_NOT_FOUND` buried in a stack trace. The CLI's module loader now detects a missing **bare** dependency and prints *"…its dependency 'X' is not installed. Run `npm install` in your project root first."*

New tests: `test/loud-missing-table.test.js` (cross-engine signature detection + SQLite end-to-end: missing table throws, existing/empty table still returns `[]`), `test/cli-ensure-database.test.js` (schema fallback exposes `createDatabase`, safe no-op on SQLite), `test/cli-friendly-missing-dep.test.js` (detection matches Node's real `ERR_MODULE_NOT_FOUND` shape). A gated cross-engine integration test asserts the missing-table throw against live MySQL/Postgres. Full suite green (0 fail, 254 pass, 20 gated-integration skipped offline); 0 lint errors.

## v1.4.0 — security hardening + atomic writes (production/enterprise pass)

A focused security & enterprise-readiness pass across all three engines (SQLite / MySQL / Postgres). The parameterized query path (`$$` / `$` → bound parameters) was already safe; this release closes the surfaces around it and makes multi-row writes atomic.

**Security — LIMIT/OFFSET injection (high, reachable).** `.take()` / `.skip()` values are interpolated into `LIMIT` / `OFFSET`, which cannot be parameterized on any engine. Pagination is the single most common place an application forwards raw user input (`?page=`, `?limit=`), so a non-numeric value was a direct injection vector — and SQLite/Postgres interpolated it verbatim (MySQL coerced with `Number()`, degrading to a `LIMIT NaN` error). Now:
- `.take()` / `.skip()` **validate at the setter** — a value must be a non-negative safe integer (a clean numeric string like `'10'` is coerced; anything else throws a clear error).
- Every engine additionally re-coerces at the SQL boundary (`_safeRowCount`) as defense-in-depth, so a hand-mutated `script.take`/`.skip` can never reach the SQL string non-numeric.

**Security — operator whitelist (defense-in-depth).** The SQL operator emitted into a `WHERE`/`AND` clause is now re-asserted against a fixed allowlist (`Tools.assertSafeOperator`) at the SQL boundary in all three engines. The lambda parser already restricts operators, but this guarantees a hand-built or future-parser query object can never smuggle SQL through the operator slot.

**Security — literal escaping (correctness + defense-in-depth).** Inline lambda literals (the non-parameterized `'${arg}'` branch) now double the single quote (ANSI `''` escape, correct on all three engines) via `Tools.escapeSqlLiteral`. This fixes a real correctness bug (values like `O'Brien` in an inline literal produced invalid SQL) and hardens string-built queries. Postgres previously did **no** escaping here; MySQL's `buildAnd` didn't either. Runtime user values should still use `$$` / `$` parameter binding — this only backstops the literal path.

**Security — identifier escaping.** MySQL identifier quoting now escapes embedded backticks (`` ` `` → ``` `` ```); Postgres already escaped `"`. Field names from the lambda parser are already word-char-restricted, so this is defense-in-depth.

**Enterprise — atomic `saveChanges()` on MySQL & Postgres.** Previously only SQLite wrapped a multi-entity `saveChanges()` in a transaction; MySQL and Postgres autocommitted one statement at a time, so a mid-batch failure left **partial data**. MySQL and Postgres engines gained `startTransaction` / `endTransaction` / `errorTransaction` (a dedicated pooled connection/client held for the batch, routed through `_runWithParams`), and `saveChanges()` now brackets all inserts/updates/deletes in a single transaction on every engine — a failure rolls the whole batch back.
- The batch-insert/update/delete **fallbacks** (which retry row-by-row when a bulk statement fails) are now **savepoint-protected** (`savepoint` / `releaseSavepoint` / `rollbackToSavepoint` on every engine). Without this, Postgres marks a transaction "aborted" after the first error and refuses every subsequent statement — so the old bare try/catch fallback would have turned one failed bulk into a fully failed `saveChanges()`. The fallback now rolls back to a clean savepoint first; if it too fails, it propagates to a full rollback.

**Production guidance (docs).** New [`docs/SECURITY.md`](docs/SECURITY.md): how parameterization works, the safe raw-SQL path (`ctx.query(sql, params)`) vs. the verbatim `.raw()` escape hatch, enabling TLS for MySQL/Postgres (transport is plaintext unless you pass `ssl` — no insecure `rejectUnauthorized:false` override exists anywhere), and the identifier-injection caveat for schema/migration definitions built from untrusted input.

New tests: `test/security-hardening.test.js` (11 tests — take/skip validation at the setter and all three engines, operator whitelist accept/reject incl. per-engine `buildWhere` rejection of a tampered operator, literal escaping unit + per-engine `buildWhere` shape + SQLite end-to-end apostrophe round-trip and neutralized-injection, atomic-rollback on a failed batch, and the transaction/savepoint contract on every engine). Two gated cross-engine integration tests assert atomic rollback and take/skip rejection against live MySQL/Postgres. Full suite green (0 fail, 248 pass, 18 gated-integration skipped offline); 0 lint errors.

**Verification note (unchanged standing caveat):** executed on SQLite here (including the atomic-rollback and escaping end-to-end tests); MySQL/Postgres transaction wrapping and SQL shapes are covered by code review, SQL-string assertions, and the gated CI integration suite (no live MySQL/Postgres server in this environment).

## v1.3.3 — `.toList()` no longer silently caps at 1000 rows

**Bug (high — silent data loss):** `.toList()` injected a default `LIMIT 1000` whenever the caller hadn't chained `.take()`. Any query matching more than 1000 rows silently returned only the first 1000 — no error, no warning, undocumented. Aggregates derived from the result (counts, sums, "does X exist?") were silently wrong. The cap was also gated on `entityMap.length === 0`, so an `.include()` query was **not** capped while the same query without an include **was** — identical-looking calls behaved differently. (EF/LINQ's `ToList()`, which this API mirrors, returns everything.)

**Fix:**
- Removed the implicit cap in `toList()` — it now returns **all** matching rows. `.take(n)` still limits explicitly, and `.include()` / non-include queries now behave identically.
- Removing the cap exposed a latent bug it had been masking: SQLite and MySQL reject a bare `OFFSET` with no `LIMIT`, so `.skip()` **without** `.take()` would have produced invalid SQL. `buildSkip()` now emits valid pagination on every engine:
  - **SQLite** — `LIMIT -1 OFFSET n` (`-1` = no upper bound)
  - **MySQL** — `LIMIT 18446744073709551615 OFFSET n` (max `BIGINT UNSIGNED`, the documented "all rows from offset" sentinel)
  - **Postgres** — `OFFSET n` (a bare `OFFSET` is already valid; left as-is)

New test: `test/tolist-no-implicit-limit.test.js` — SQLite executes 1500-row `toList()` (returns all), `where().toList()` (> 1000), `.take()` still limits, bare `.skip()` pages to the end, `.skip().take()` windows; plus `buildSkip()` SQL-shape assertions for all three engines. A gated cross-engine integration test seeds 1500 rows and asserts `toList()`/bare-`.skip()` against live MySQL/Postgres. Full suite green (0 fail); 0 lint errors.

## v1.3.2 — migration CLI auto-creates a missing MySQL/Postgres database

**Bug (critical for first deploys):** `update-database` printed *"Instantiating Context (this will create the database if it doesn't exist)…"*, but it `await`ed the raw `context._initPromise` directly. When the target database didn't exist, that promise rejected with `Unknown database 'X'` (MySQL) / `database "X" does not exist` (Postgres), and the catch block merely reported failure and exited — it **never invoked the auto-create** (`_createDatabaseFromConfig` + retry) that lives in `schema._ensureReady()`. So a first-time deploy against an empty server failed with a confusing error despite the CLI claiming it would create the database. (Confirmed present through 1.3.1.)

**Fix:**
- New shared bootstrap `Migrations/contextInit.js` → `instantiateReadyContext(ContextCtor)` routes context construction through `schema._ensureReady()`, which auto-creates a missing MySQL/Postgres database and retries the connection. It marks the returned context `_ready` so later `_execute()`/`query()` calls don't re-await the now-settled (rejected) original init promise. SQLite is unaffected (the driver creates the file on open).
- `update-database`, `update-database-restart`, and `update-database-all` now use it. `update-database-restart`/`-all` additionally never awaited async MySQL/Postgres init at all — also fixed.

**Deep-dive findings (fixed in the same release):**
- `context.query()` blindly awaited `_initPromise`, so after the auto-create retry swapped in a live engine it could still re-throw the stale rejection. It now goes through `_ensureReady()` (short-circuits on `_ready`).
- `add-migration-all` constructed contexts **without** `MASTERRECORD_SCHEMA_ONLY`, unlike the single `add-migration` — so generating migrations for all contexts needlessly required a reachable database (and hit the missing-DB init path on MySQL/Postgres). Now schema-only, matching `add-migration`.
- Reviewed the remaining construction sites: `ensure-database` (dedicated create — correct), per-migration `new Migration(ContextCtor)` (each runs `schema._ensureReady()` internally — correct), and the rollback commands `update-database-down`/`-target` (auto-create is intentionally **not** applied — you can't roll back a database that was never created; `-down` already awaits init, `-target` never queries its bootstrap context).

New tests: `test/cli-context-init.test.js` (SQLite: bootstrap returns a ready, queryable context) and a gated `[engine] migration bootstrap AUTO-CREATES a missing database` integration test (drops a throwaway DB, bootstraps, asserts it was created and is queryable). Full suite green (0 fail); 0 lint errors. The live auto-create assertion runs in CI against the MySQL/Postgres service containers.

## v1.3.1 — portable snapshots + heterogeneous batch inserts

**Fixed — Windows-generated migration snapshots broke Linux deploys (critical).**
`createSnapShot` stored `contextLocation` straight from `path.relative()`, which
emits backslashes on Windows. On Linux a backslash is a literal filename
character, so the CLI's `path.resolve()` built a bogus specifier and the ESM
import of the context died with `ERR_INVALID_MODULE_SPECIFIER` **before any
migration ran** — a backend container crash-looped at boot even with a fully
up-to-date database. Fix on both ends: `Migrations/pathUtils.js` gains
`toPosixPath()` (every `\` → `/`; forward slashes are valid on all platforms
Node supports, so Windows behavior is unchanged); the snapshot **writer**
normalizes `contextLocation` before serializing, and every CLI **read** site
normalizes on load — so already-committed backslash snapshots in user repos
work without regeneration.

**Fixed — `bulkInsert` built one INSERT from heterogeneous rows (MySQL +
Postgres).** The multi-row INSERT took its column list from the FIRST entity
but appended EACH entity's own placeholder group. Batched rows with different
populated field sets (the builder skips unset optional columns and auto-PKs)
produced a malformed statement — MySQL `ER_WRONG_VALUE_COUNT_ON_ROW` — and the
context silently fell back to slow per-row inserts on every such batch; worse,
rows whose column COUNT matched while the column SET differed would have landed
values in the wrong columns. Now rows are sub-grouped by identical column
signature and ONE multi-value INSERT is emitted per signature (no NULL-padding
to a column union — an omitted column keeps its DB-level `DEFAULT`, pinned by a
new integration test). Postgres `$n` placeholders renumber per statement, and
results map back to entities in their **original input order** — the contract
`context._processBatchInserts` relies on, which also fixes a latent id
misalignment when one batch spanned multiple tables. SQLite is unaffected (it
loops single inserts in a transaction).

**Tests.** Cross-engine integration tests now quote table identifiers per
engine (`user` is reserved in Postgres, and unquoted DDL case-folds to a
different relation than the engine's quoted writes), and every test body runs
in `try/finally` so `ctx.close()` always releases the pool — a failing test can
no longer hang the `node --test` runner. New `[engine] heterogeneous batch
stays on the bulk path` test pins the bulkInsert fix on both live engines.

## v1.3.0 — full builder type set + inline `env()` config

**Added — builder convenience type methods.** Every column type the engines'
DDL mappers already supported but the entity builder didn't expose now has a
method: `date()`, `datetime()`, `timestamp()`, `float()`, `decimal()`, `bigint()`,
`json()`, `uuid()`, `binary()`. Previously only `string/text/integer/time/boolean`
had methods and everything else required the generic `.type('…')`. Each resolves to
a valid SQL column type on SQLite, MySQL, and Postgres (verified end-to-end).

**Fixed — `context.env()` inline configuration object.** `env()` is documented (its
JSDoc `@example` and the README) to accept an inline config object —
`this.env({ type: 'sqlite', connection: './db/' })` — but it always treated its
argument as a folder path and threw `The "path" argument must be of type string` for
objects. `env()` now branches: an object is used directly as the config; a string
still resolves to `env.<NODE_ENV>.json` (keyed by context class name). No change to
the file-path behavior.

**Docs.** README + MIGRATIONS_GUIDE corrected: entity fields are builder **methods**
(`id(db){ db.integer().primary().auto(); }`), not constructor object-literals (the
schema builder reads prototype methods and ignores `this.x = {…}` properties); env
JSON files are keyed by the context class name; the context file is named after the
context class so the migration CLI (`enable-migrations AppContext`) can resolve it.

Tests: `test/builder-type-methods.test.js`, `test/env-inline-config.test.js`.

## Tooling — cross-engine integration tests + CI (no package change)

Closes the long-standing verification caveat ("executed on SQLite; MySQL/Postgres verified by code-reading"). Each engine's `bulkInsert` is structurally different (SQLite loops single inserts; MySQL builds one multi-row `VALUES` + `insertId`; Postgres multi-row `VALUES … RETURNING`), so "green on SQLite" does not prove "green on MySQL/Postgres".

- **`test/integration/cross-engine.test.js`** — runs the real write/DDL paths against a live server: batch/single `.set()` parity (1.2.10), multi-row `bulkInsert` + auto-PK retrieval, and an executed `alterColumn` type change (1.2.9). Gated on `MR_TEST_MYSQL_URL` / `MR_TEST_PG_URL`; unset → skipped, so the default `npm test` stays SQLite-only and offline.
- **`.github/workflows/test.yml`** — CI matrix (Node 20/22) with `mysql:8` + `postgres:16` service containers wired to those env vars, so every push executes all three engines. Runs lint + the full suite.
- **`docker-compose.test.yml`** — spin the same databases up locally to run the integration suite on your machine.

None of this ships in the npm tarball (`test/`, `.github/`, compose file are outside the `files` allowlist) — it's repo tooling only, so no version bump.

## v1.2.10 — batch/single insert parity (.set() setters, defaults, timestamps, relationships)

**Bug:** masterrecord had two INSERT write paths that didn't agree. A **single** insert (1 entity) routed through `insertManager`, which applies `.set()` setters, default values, auto timestamps, `belongsTo` FK resolution and validation. A **batch** insert (≥2 entities) called `engine.bulkInsert(entities)` **directly**, bypassing `insertManager` entirely. So saving ≥2 entities at once handed the raw, un-transformed model values straight to the engine — e.g. a field whose `.set()` maps a label to an int (`"operator"→2`) reached an INTEGER column as the string `"operator"`, the engine's type validator threw, and the whole batch **fell back to slow per-row inserts**. Correct data landed (via the fallback), but it was noisy and defeated the batch optimization. The batch path also **silently dropped child-relationship rows** (`hasMany`/`hasOne`/`hasManyThrough`), which only the per-entity path inserts.

**Fix (engine-agnostic — applies to SQLite/MySQL/Postgres):**
- `insertManager` now exposes **`prepareInsertModel(entity)`** — the exact `clearAllProto → validateEntity (normalize: .set/defaults/timestamps) → belongsToInsert` pipeline that `runQueries` uses, minus the execute. `runQueries` was refactored to call it, so single and batch share **one** normalization source of truth.
- The context **batch path now runs every entity through `prepareInsertModel`** before building the bulk INSERT, so the fast path produces byte-for-byte identical column values to the single path (and inserts the clean, *set-once* model — no double transform).
- Entities carrying **assigned child-relationship data** are detected (`_batchEntityHasChildren`, own-keys only so no lazy getter is triggered) and routed through the full single-insert path so their children are inserted instead of dropped. The remaining flat entities still get one fast batched insert.
- The existing fallback-to-per-row-on-error safety net is preserved.

New test: `test/batch-insert-set-transform.test.js` — batch applies `.set()` and uses the fast path (no fallback), single/batch store identical values, `prepareInsertModel` returns a clean set-once model, and the child-routing predicate. Full suite **641/641, 0 lint errors**. Verified executing on SQLite; the fix lives in engine-agnostic code (`context.js` + `insertManager.js`), so all three engines share it.

## v1.2.9 — alterColumn type changes (SQLite rebuild + affinity-aware no-op)

**Bug:** `alterColumn` on SQLite emitted invalid SQL (`near ")"`). SQLite has no `ALTER`/`MODIFY COLUMN`, and `schema.alterColumn`'s builder path was handed an empty/missing table schema, producing `CREATE TABLE x ()`. Additionally, `string→text` is a no-op on SQLite (both TEXT affinity) yet it still attempted a rebuild.

**Fix:**
- **SQLite** `alterColumn` now reconciles the table to its entity definition via `syncTable`'s proven rebuild (rename → recreate with the new schema → copy common columns → drop old). It is a **no-op when the type is unchanged at SQLite's affinity level** (`string→text`, `int→bigint`), and performs a **data-preserving rebuild on a real change** (e.g. `integer→text`).
- **`needRebuildSQLite`** now compares the **resolved SQLite affinity** of the desired vs existing column type, catching *any* real type change. The previous check hardcoded only boolean/string/integer and missed most.
- **MySQL** (`MODIFY COLUMN`) and **Postgres** (`ALTER COLUMN … TYPE`) keep their native type-change DDL — verified to emit correct SQL.
- `alterColumn` now `await this._ensureReady()` (parity with the other schema methods) and throws a clear error if the entity schema can't be resolved on SQLite (instead of emitting broken DDL).

New test: `test/alter-column-type.test.js` — SQLite `string→text` no-op (data intact), SQLite `integer→text` rebuild (column becomes TEXT, rows preserved), and MySQL/Postgres SQL output. Verified executing on SQLite; MySQL/Postgres via SQL-string assertions (no live servers here). Full suite 613/613, 0 lint errors.

## v1.2.8 — batched-insert auto-increment PK handling

**Bug:** the batched-insert path could fail with `Type mismatch for <Entity>.id: Expected integer, got function` for an unset auto-increment primary key, then fall back to individual inserts (which handled it). The INSERT builder (`_buildSQLInsertObjectParameterized`, shared by single + batch inserts) only skipped the auto-PK when its value was `undefined`/`null`. When the unset PK surfaced as its **schema-definition function** (`id(db){…}`, e.g. when the row is a class instance rather than a `.new()` data instance), the builder fell through to the type validator and threw.

**Fix (all three engines):** an auto-increment primary key is database-assigned and is now **never emitted in the INSERT unless the caller set an explicit value** — "unset" is recognized whether it surfaces as `undefined`, `null`, or a function. A function value is treated as never-valid for any column (a leaked schema method/getter) and skipped. Single- and batched-insert paths share the builder, so both behave identically; an explicitly-set PK value is still honored.

New test: `test/bulk-insert-autopk.test.js` — builder excludes a function-valued auto-PK (and an `undefined` one), honors an explicit value, and an end-to-end `bulkCreate` assigns auto IDs across a batch with no fallback. Verified on SQLite; the MySQL/Postgres builders received the identical change.

## v1.2.7 — public engine-agnostic raw-SQL escape hatch (`ctx.query` / `ctx.execute`)

Adds a public, portable raw-SQL API so apps stop reaching into `ctx.db` (the raw, engine-specific driver). `ctx.db.prepare()` is better-sqlite3's synchronous API; mysql2/pg have no `.prepare()`, so code written against `ctx.db` "works on SQLite, breaks on MySQL." The only engine-agnostic path was the private `context._execute` (the migration/DDL path, which logs as a migration and doesn't return rows on SQLite).

- **`ctx.query(sql, params)`** (alias **`ctx.execute(sql, params)`**) — runs raw SQL on SQLite/MySQL/Postgres and returns an **array of row objects** for row-returning statements; executes writes (returns the driver's write result). Placeholders are engine-native (`?` for SQLite/MySQL, `$1,$2,…` for Postgres). Each engine gained a matching `query()` method (SQLite uses `stmt.reader` to pick `all()` vs `run()`; pg normalizes `result.rows`).
- **DX guard (loud-failure parity):** on MySQL/Postgres, `ctx.db.prepare()` (and `.pragma()`) now throw a descriptive error pointing to `ctx.query()` instead of the generic "is not a function". `ctx.db` is never used internally (the engines hold their own pool), so this only affects user-facing access; every real driver method is forwarded untouched. SQLite's `ctx.db` is the real better-sqlite3 handle and is unaffected.

This closes the entire "works on SQLite, breaks on MySQL" class for legitimate raw-SQL cases (e.g. cross-context FK updates the query builder can't express). Prefer the ORM where possible; `ctx.query()` is the escape hatch.

New test: `test/raw-query-escape-hatch.test.js`. Docs: README "Raw SQL Queries" + API reference updated; TROUBLESHOOTING gains a "`ctx.db.prepare is not a function`" entry. Suite green; 0 lint errors.

> Verified executing on SQLite (rows/writes/params). The MySQL/Postgres `query()` and the `ctx.db` guard share the same code shape but aren't run against live servers here.

## v1.2.6 — idempotent addColumn (skip-if-exists)

`schema.addColumn` now **skips if the column already exists**, symmetric with `dropColumn`'s skip-if-gone and `createTable`'s `IF NOT EXISTS`. None of SQLite/MySQL support `ADD COLUMN IF NOT EXISTS`, so it probes the live schema via `getTableInfo` (which throws on a real introspection error — so a genuine failure still aborts loudly; only a clean "already present" result short-circuits, with a `[masterrecord:migration]` skip log).

Effect: re-running a migration, or applying one to a database that already has part of the schema, is now safe — the per-migration guards added in 1.2.3 become belt-and-suspenders rather than load-bearing. (belongsTo FK columns are matched by their `foreignKey` name.)

New test: idempotent-addColumn case in `test/migration-self-contained.test.js`. Suite green; 0 lint errors.

## v1.2.5 — documentation catch-up

Docs-only. Brought `docs/MIGRATIONS_GUIDE.md` up to date with the 1.2.x work that was previously only in this changelog:

- New **Indexes** section (`createIndex` / `createCompositeIndex`, incl. `unique`).
- New **Partial / filtered indexes** section (`where`) with the per-engine matrix (Postgres/SQLite native, MySQL throws).
- New **Reliability & observability** section: self-contained generated migrations, loud-failure semantics (no silent no-ops), and the `[masterrecord:migration]` DDL logging + `MR_SILENT_MIGRATIONS` env var (which was undocumented).

No code changes.

## v1.2.4 — partial / filtered indexes (enterprise parity)

Adds a `where` option to `createIndex` and `createCompositeIndex`, bringing masterrecord to parity with EF Core (`HasFilter`), TypeORM/Sequelize (`where`), Rails (`:where`) and Django (`condition`). The canonical use is **one-default-per-scope** — at most one `is_default = 1` per `scope_id`, enforced by the database:

```javascript
// declarative (context)
this.compositeIndex(Setting, ['scope_id'], { unique: true, where: 'is_default = 1' });

// or in a migration
await this.createCompositeIndex({ tableName: 'Setting', columns: ['scope_id'], indexName: 'one_default', unique: true, where: 'is_default = 1' });
// single-column: await this.createIndex({ tableName, columnName, indexName, unique: true, where });
```

- **PostgreSQL / SQLite:** native partial index (`CREATE [UNIQUE] INDEX … WHERE <predicate>`).
- **MySQL:** has no partial indexes — masterrecord **throws** at migration time with a clear message (rather than silently emitting a non-filtered index that would enforce the wrong constraint). Enforce the invariant in the write path or via a generated column. This matches how EF Core / Rails / Django behave on MySQL.
- `where` flows through the full pipeline: entity `static compositeIndexes`, `context.compositeIndex()`, the snapshot diff, and the generated (self-contained) migration. `compositeIndex()` now also accepts a single column.
- `createIndex` (single column) gained `unique` support along the way.
- `where` is a raw, developer-authored SQL predicate (like identifiers) — not for user input.

New tests: `test/partial-index.test.js` — builder output (PG/SQLite emit `WHERE`, MySQL throws), an end-to-end SQLite test proving a second default per scope is rejected, and a declarative round-trip. Suite green; 0 lint errors.

## v1.2.3 — self-contained incremental migrations (fixes silent addColumn no-op across DBs)

**Bug:** an incremental `addColumn` migration could silently no-op on a second database (column never added, migration still recorded as applied). Reproduced and root-caused on prod MySQL.

**Mechanism:** `update-database` does not run the literal op in the migration file — it calls `buildUpObject(committedSnapshot.schema, currentEntities)` and passes the result as `table` to `up(table)`. The generated `await this.addColumn(table.public_token)` therefore depended on `table.public_token` being populated, which only happens when that column is in the **snapshot↔entities diff** (`item.newColumns`). The committed snapshot is shared and gets advanced by whichever DB you migrate first (e.g. dev); every subsequent DB (e.g. prod) then diffs to **empty** for that column → `table.public_token` is `undefined` → `schema.addColumn(undefined)` hit its silent `if(table){…}` guard → nothing ran, migration marked applied. `createTable` was immune because `buildUpObject` populates every table regardless of diff; only incremental column ops were affected.

**Fixes:**
1. **Self-contained generation.** `add-migration` now bakes the full column spec inline — `await this.addColumn({ tableName, name, type, … })` instead of `await this.addColumn(table.public_token)`. Migrations replay deterministically on every database, independent of snapshot state (the standard Rails/Knex/TypeORM model). Applies to `addColumn` and the symmetric `dropColumn` (incl. up/down).
2. **Fail loudly.** `schema.addColumn` / `dropColumn` now throw a descriptive error on an incomplete/undefined operand ("…snapshot is ahead of this database…") instead of silently skipping — so legacy `table.<col>`-style migrations can never silently lose a column again.
3. **Readiness symmetry.** `addColumn` / `dropColumn` now `await this._ensureReady()` (like `createTable`), and throw if no dialect is active — closing the related (theoretical) async-init gap.

New tests: `test/migration-self-contained.test.js` (generation bakes a literal; self-contained add applies despite an empty diff; loud throw on incomplete operand). Suite green (same single pre-existing failure); 0 lint errors.

> Existing already-generated migrations keep working; if one uses the old `table.<col>` form and hits the empty-diff case, it now **throws loudly** (fix #2) instead of silently skipping — regenerate it to get the self-contained form.

## v1.2.2 — deterministic migration snapshots (no transient `tableName` leak)

The generated `*_contextSnapShot.json` could differ run-to-run for an unchanged schema, producing noisy git diffs and occasional spurious "schema changed" detections.

**Root cause:** `buildUpObject()` attached a transient `tableName` to column objects in place (`columnInfo.new[column].tableName = item.name`). Because `cleanEntities()` shallow-copies, those column objects are shared with the schema serialized into the snapshot — so `tableName` leaked in, but only onto the columns that happened to change that run.

**Fix:**
- `buildUpObject()` now tags a **copy** (`{ ...col, tableName }`) instead of mutating the shared column object — the migration template/query-builder still gets the `tableName` it needs, but the schema definitions stay clean.
- `createSnapShot()` normalizes the schema before writing (strips any transient `tableName` from column defs), so the persisted snapshot is deterministic regardless of upstream mutation.

Result: two consecutive snapshot generations of an unchanged schema are now **byte-identical**. New test: `test/snapshot-determinism.test.js`.

> Note: the related *live-timestamp* non-determinism (a `created_at`-style snapshot value changing each run) is **not** a masterrecord bug — it comes from a model/seed using a JS-evaluated default (`Date.now()`/`new Date()`), which is re-evaluated per context build. Pin it with a SQL default (`default('CURRENT_TIMESTAMP')`) or set it in a `beforeSave` hook.

## v1.2.1 — Postgres multi-schema support (configurable schema / search_path)

Closes the gap noted in 1.2.0: a table living in a schema outside the connection's `search_path` was read as "absent" during migrations. You can now target a schema explicitly:

```javascript
await db.env({ type: 'postgres', /* … */, schema: 'tenant1' });
// or: searchPath: 'tenant1,public'
```

- The schema is applied to **every pooled connection** via libpq's `search_path` startup option (`PostgresSyncConnect` sets `options: '-c search_path=…'`). Introspection (`current_schemas`), migrations/DDL, and runtime queries then all resolve to it — no per-identifier qualification, matching how Knex's `searchPath` works.
- On connect, `CREATE SCHEMA IF NOT EXISTS "<schema>"` runs so a fresh deploy self-creates the schema before any table lands in it.
- `schema: 'x'` expands to search_path `x,public`; use `searchPath` for an explicit ordered list (first entry = where new tables are created).
- Schema/searchPath identifiers are strictly validated (letters/digits/underscore, non-leading digit) — invalid names throw at connect rather than being interpolated into the connection string or `CREATE SCHEMA`.
- Backward compatible: with neither option set, behavior is unchanged.

All Postgres engine connections (initial connect + post-create retry) honor the option; the admin pool used to `CREATE DATABASE` intentionally doesn't need it.

New tests: `test/postgres-search-path.test.js` (resolution + injection-safe validation). Verified by unit test; end-to-end relies on the standard libpq `options` parameter (no live Postgres in CI here).

## v1.2.0 — reliable schema introspection + observable migrations (fixes silent column-skip)

**Bug:** adding a column to an existing table could silently no-op on MySQL/Postgres — the column was never added, with no error. Root cause: `tableExists()` and `getTableInfo()` wrapped everything in `catch (_) { return false / [] }`. Any real introspection failure (a connection/permission/`INFORMATION_SCHEMA` error, or — on Postgres — a `search_path` mismatch) was disguised as *"table absent."* `schema.createTable()` then took its blind `CREATE TABLE IF NOT EXISTS` branch, which is a no-op on an existing table, so `syncTable()` (the code that adds the missing column) never ran. Compounded by migration DDL only being logged when `NODE_ENV !== 'production'`, the whole thing was invisible in prod. SQLite was unaffected in practice because its introspection is a local `PRAGMA` that essentially never errors.

**Fix (all three engines + shared schema layer):**
- **Introspection no longer lies.** `tableExists()` / `getTableInfo()` now distinguish a *genuinely-absent* table (zero rows → `false` / `[]`) from a *real failure* (now **throws** with a descriptive `masterrecord: … introspection failed: …` message). A failed introspection therefore aborts the migration loudly instead of silently routing to a no-op create.
- **Migrations are observable in production.** DDL run via `_execute` is always logged as `[masterrecord:migration] …` (independent of `NODE_ENV`; set `MR_SILENT_MIGRATIONS=true` to opt out). Runtime queries keep their existing dev-only `[SQL]` logging.
- Removed the stale `// todo need to work on add column for mysql` — `addColumn()` already works on every engine and now fails loudly on error.

**Postgres note:** introspection is scoped to the connection's `search_path` (`current_schemas(false)`); a table in a schema outside the search_path still reads as absent. Surfacing/handling non-default schemas is a separate feature, but real errors now throw rather than masquerading as absence.

New tests: `test/schema-sync-introspection.test.js` (createTable syncs a missing column on an existing table; introspection throws on real failure vs `[]`/`false` on genuine absence). Verified on SQLite; the same code paths apply to MySQL/Postgres.

## v1.1.9 — docs: correct the seed-data section

README "Seed Data" docs described a code path that doesn't exist. Corrected to match what `add-migration` actually generates (verified against `Migrations/migrationTemplate.js`):

- Context-level `this.dbset(T).seed({…})` compiles to idempotent **`this.seed('T', …)`** calls — not `table.T.create({…})` (which is not a real method and never emitted).
- **Both** routes (context-level and hand-written `this.seed()`) are idempotent (`INSERT OR IGNORE` / `INSERT IGNORE` / `ON CONFLICT DO NOTHING`); the old docs wrongly claimed context-level seeds were non-idempotent and had to be removed after the first run.
- Removed the false "triggers lifecycle hooks / validators" benefit — generated seeds are raw parameterized INSERTs and do **not** run `beforeSave`/`afterSave`/validators (added a note to use `context.Entity.new()` + `save()` when you need those).
- Fixed the upsert example to the real generated form (`this.context.T.where(...).single()` + `existing.save()` + `this.seed(...)`).

Docs-only; no code changes.

## v1.1.8 — entity internals/methods are non-enumerable (fixes spread/JSON data loss)

**Bug:** entity instances exposed their internals (`__entity`, `__context`, `__ID`, `__dirtyFields`, `__state`, `__name`) and helper methods (`toJSON`, `toObject`, `save`, `delete`, `reload`, `clone`) as **enumerable** own properties (attached by object literal / plain assignment). So spreading or `Object.assign`-ing an entity:

```js
const w = await ctx.Workspace.where(x => x.id == $$, id).single();
const out = { ...w, role: 'owner' };
JSON.stringify(out);   // before: {"id":28,"name":"..."} — `role` silently dropped
```

Two failure modes: (1) the **copied `toJSON`** ran on the plain object and rebuilt output from the original columns only, silently discarding any key the caller added; (2) `__context` (the whole DB context) leaked into the copy and could make `JSON.stringify` throw on its circular structure. `Object.keys(entity)` also returned methods + internals.

**Fix:** internals and helper/hook methods are now defined non-enumerable in both entity-construction paths — `Entity/entityTrackerModel.build()` (queried entities) and `QueryLanguage/queryMethods.new()` (new entities). Column accessors stay enumerable (and the FTS `__rank` column too). `{ ...entity, extra }` now serializes correctly and `Object.keys(entity)` returns only columns.

**Engine coverage:** the fix is in shared, engine-agnostic hydration code — all entities (SQLite, MySQL, Postgres) are built through the same `build()` / `new()`. (Regression test runs on SQLite; the code path is identical for the other engines.)

## v1.1.7 — clear remaining safe lint errors (0 errors)

Follow-up to 1.1.6. ESLint now reports **0 errors** (192 `no-var`/`no-redeclare` warnings remain, intentionally deferred — see below). No runtime behavior changes; full test suite green (same single pre-existing `count-no-from-audit` failure).

- **`no-prototype-builtins` (9):** `obj.hasOwnProperty(k)` → `Object.prototype.hasOwnProperty.call(obj, k)`.
- **`no-case-declarations` (23):** wrapped `switch`-`case` bodies that declare `const`/`let` in blocks (SQLite/MySQL/Postgres engines).
- **`no-unused-vars` (61):** removed genuinely-unused imports/locals (verified safe — e.g. an unused `PostgresEngine` import in `context.js`, which builds the PG engine via `PostgresClient`/`__postgresInit`, and an unused `tools` import in `deleteManager.js`), prefixed unused params/catch bindings with `_`.
- **`eqeqeq` (12):** switched the rule to `'smart'` (permits the `x == null` null-or-undefined idiom) and converted the lambda-DSL string comparisons in `queryScript` to `===`.
- **`prefer-const` (2):** in `queryScript`.

**Deferred (now `warn`, not `error`):** `no-var` (123) and `no-redeclare` (69). These live in legacy var-heavy engine internals; mechanically converting them across the MySQL/Postgres code paths — which the local test run (SQLite only) does not exercise — risks silent regressions. Tracked for a dedicated, individually-verified pass.

## v1.1.6 — lint-driven bug fixes + ESLint tooling

Set up ESLint (flat config, eslint 9 + `globals.node`) with a `lint`/`lint:check` script and ran it across the codebase. Beyond the mechanical `var`→`const`/`let` autofix (safe; full test suite still green), the lint surfaced several genuine bugs, now fixed:

- **CLI rollback-to-target was broken.** The migration rollback handler in `Migrations/cli.js` referenced `contextAbs` without ever defining it (every other handler does `const contextAbs = path.resolve(snapDir, contextSnapshot.contextLocation)`), so the command threw `ReferenceError` the moment it tried to load the context. Added the missing resolution.
- **SQLite multi-field UPDATE could drop SET clauses.** `SQLLiteEngine` had two `case "belongsTo"` blocks in the UPDATE builder (a duplicate-case). The one that won **overwrote** the accumulated `argument` instead of appending — so an UPDATE touching a `belongsTo` field plus other fields would lose the other `SET` assignments. Fixed to append and removed the dead duplicate.
- **`migrations.js` dead/broken branches.** `template()` had `if (item.old === null)` / `if (item.new === null)` blocks referencing an undefined `column`; old/new are always `{}` or an object (never `null`), so they never ran — removed.
- **`MasterValidator` (mastercontroller sibling pattern)** — n/a here; see mastercontroller 2.0.6.
- Removed unreachable `break` statements after `return` in `migrationMySQLQuery.boolType`, a no-op self-assignment in `SQLLiteEngine`, and wrapped an intentional assignment-in-condition in `queryScript` to satisfy `no-cond-assign`.

Runtime behavior is unchanged except where noted (the bug fixes). Test suite: green (same single pre-existing `count-no-from-audit` failure as prior releases).

> Note: a number of non-functional stylistic lint findings remain (legacy `var`/`no-redeclare`-heavy internals). These are being addressed separately to avoid risky mechanical rewrites of engine paths that aren't covered by the local (SQLite-only) test run.

## v1.1.5 — clean npm tarball: add a `files` allowlist

The package had no `files` field, so `npm publish` swept the whole working tree. The 1.1.4 tarball shipped `.claude/settings.local.json` (a local editor-settings file that should never have been published), all 20 `test/*.test.js` files, test fixtures, and the eslint/prettier configs — none of which belong in a consumed package.

- Added a `files` allowlist: top-level `*.js`, `Cache/`, `Entity/`, `QueryLanguage/`, `Migrations/` runtime modules, `docs/`, `CHANGES.md`, `LICENSE` (npm always also includes `readme.md` and `package.json`). `bin` (`Migrations/cli.js`) still ships.
- Excluded `**/*.test.js` (including the colocated `Migrations/pathUtils.test.js`) and the dev configs via `files` negation patterns.
- Added `.claude/` to `.gitignore`.

Result: tarball dropped from publishing ~65 files to 42 — runtime code + docs only. No source/API changes; runtime behavior is identical to 1.1.4.

## v1.1.4 — re-publish: include the entityTrackerModel.js fix that 1.1.3 missed

v1.1.3's commit dropped one of the two files it was supposed to ship — the `Entity/entityTrackerModel.js` change. macOS's case-insensitive filesystem combined with git's case-sensitive index: the file is tracked as `Entity/EntityTrackerModel.js` (capital E), the disk had `entityTrackerModel.js` (lowercase e), and `git add Entity/entityTrackerModel.js` silently no-op'd against the capital-E tracked path.

Effect on 1.1.3: the **loaded-entity** FK crash described in v1.1.3's changelog was NOT actually fixed in the published package. `.new()` entities did get the fix (the queryMethods.js change shipped correctly).

v1.1.4 ships exactly the same intent as v1.1.3, with the tracker file actually included. If you installed 1.1.3, upgrade to 1.1.4.

## v1.1.3 — belongsTo FK column setter on both `.new()` and loaded entities

**Bug:** `belongsTo('Run')` declares a navigation property `Run` and an implicit FK column `run_id`. Two assignment paths existed but only one worked reliably:

| Path                                | Worked before? | Why                                                 |
| ----------------------------------- | -------------- | --------------------------------------------------- |
| `step.Run = id` (any entity)        | ✅             | Setter installed by relationship-models pass        |
| `step.run_id = id` (new entity)     | ⚠️ partial     | Value reached INSERT via fallback, but wasn't tracked as dirty |
| `step.run_id = id` (loaded entity)  | ❌ **crash**   | Tracker setter dereferenced `__entity['run_id'].set` — undefined → TypeError |

The loaded-entity crash forced users into the raw-SQL escape hatch on `context.db` to update FKs.

**Fix:**
- `QueryLanguage/queryMethods.js` `.new()` — for each `belongsTo` field, also install a setter on the FK column name (e.g. `run_id`). Both `step.Run = id` and `step.run_id = id` now produce identical tracked state.
- `Entity/entityTrackerModel.js` `build()` — when the DB-row iterator builds a setter for a column that has no `__entity` entry (the FK column case), guard the `.set` access and canonicalize the dirty-field name to the navigation property's name so the engine UPDATE/INSERT builders' existing belongsTo path picks it up.

Setting the FK column on a loaded entity now correctly emits an UPDATE; setting it on a `.new()` entity correctly marks the field dirty so subsequent saves include it.

3 new tests in `test/belongs-to-fk-setter.test.js` cover the three paths above.

### Known limitation: columns added by a migration after the class is loaded

If a migration adds a column but the entity class file isn't reloaded (Node's import cache is process-lifetime), assignments to the new field on `.new()` instances won't be tracked because `__entity` was built from the stale class. There's no fix possible from inside the library — restart the process after editing the model class. As a stopgap, use `context.db` to run raw SQL.

## v1.1.2 — belongsTo FK type resolution + MySQL/SQLite type-map gaps

**Bug:** `belongsTo()` hardcoded the FK column type to `integer` at entity-definition time, before the parent entity was registered. If the parent's PK was `string` / `bigint` / `uuid`, the FK was still emitted as `INTEGER`. SQLite accepted the mismatch silently (dynamic typing); Postgres and MySQL rejected inserts of string IDs into integer columns.

**Fix:** after every `dbset()` call, walk every registered entity and re-resolve each `belongsTo` column's `type` from its parent's primary-key type. Order-independent (works whether parent or child is registered first), idempotent (running multiple times produces the same result), case-insensitive on the `foreignTable` lookup.

| Parent PK type | SQLite FK | MySQL FK     | Postgres FK |
| -------------- | --------- | ------------ | ----------- |
| `string`       | TEXT      | VARCHAR(255) | VARCHAR(255) |
| `integer`      | INTEGER   | INTEGER      | INTEGER     |
| `bigint`       | INTEGER   | BIGINT       | BIGINT      |
| `uuid`         | TEXT      | VARCHAR(36)  | UUID        |

**Related cleanup in the migration type maps:**

- **MySQL** `typeManager` now handles `bigint`, `uuid`, `int`, `jsonb`, and falls back to `TEXT` for unknown types. Previously these emitted literal `undefined` into the DDL string (e.g. `` `run_id` undefined NOT NULL ``).
- **SQLite** `typeManager` now handles `bigint`, `uuid`, `int`, `float`, `decimal`, `binary`/`blob`, `json`/`jsonb`, `date`/`datetime`/`timestamp` explicitly (collapsing to the appropriate SQLite affinity). Same `TEXT` fallback as before.

17 new tests cover the resolver across all four PK types, both `dbset()` orders, and every engine's emitted DDL.

## v1.1.1 — Documentation

- Documented the v1.1.0 full-text search feature: new [`docs/FULL_TEXT_SEARCH.md`](docs/FULL_TEXT_SEARCH.md), README section, and `.search()` entry in [`docs/METHODS_REFERENCE.md`](docs/METHODS_REFERENCE.md).
- Documented `createFullTextIndex` / `dropFullTextIndex` in [`docs/MIGRATIONS_GUIDE.md`](docs/MIGRATIONS_GUIDE.md).
- Removed stale per-bug postmortem markdown files (kept their fixes; deleted the writeups).

## v1.1.0 — Portable Full-Text Search

A single API that targets each engine's native FTS implementation.

- **Migrations** — `createFullTextIndex({ tableName, columns, indexName?, config? })` and `dropFullTextIndex({ tableName, indexName? })`:
  - **SQLite** — FTS5 external-content virtual table + AFTER INSERT/UPDATE/DELETE triggers
  - **PostgreSQL** — `tsvector` column + GIN index + maintenance trigger (`config` controls `to_tsvector` config, default `'english'`)
  - **MySQL** — `ALTER TABLE … ADD FULLTEXT INDEX`
- **Runtime** — `.search({ in: [columns], query: 'terms' })` fluent method on any dbset. Composes with `.where()`, `.take()`, `.skip()`, `.orderBy()`. Each result row has a `__rank` field; default ordering is rank descending.
- 17 new tests cover DDL output per engine, generated SQL strings, and an end-to-end SQLite ranking test.

## v1.0.8 — Idempotent dropColumn + Postgres getTableInfo

- `dropColumn` is now idempotent across all engines (uses `IF EXISTS` where supported; no-op when the column is already gone).
- PostgreSQL: implemented `getTableInfo()` against `information_schema.columns` so introspection-driven migrations work.

## v1.0.7 — Postgres identifier quoting + cross-engine cleanup

- PostgreSQL: all generated DDL and DML now quotes identifiers (`"camelCase"`, `"updatedAt"`, etc.) so mixed-case entity and column names work. Previously these were lowercased silently by Postgres, breaking queries.
- Removed accidental case transformations from `buildWhere` / `buildAnd` in the SQLite, MySQL, and Postgres engines — field names are now used as declared.
- MySQL: `bulkDelete` honors the entity's actual primary key column instead of hard-coding `id`.

## v1.0.x — Bug fixes

- `.new()` setter with `transform.toDatabase`: object-valued fields were silently dropped on save. Now applied via the field transformer.
- Nested-array property assignment no longer corrupts adjacent fields.
- SQLite engine: absolute paths in `connection` were being concatenated with the project root, producing `/abs//abs/path`. Now passed through unchanged.
- Query builder parity: `ORDER BY`, `LIMIT`, `OFFSET`, `AND`, and `COUNT` are emitted consistently across all three engines. Previously each engine had a different subset of dropped clauses depending on the call path.
- CLI `update-database`: now applies every pending migration via a tracking table, not just the latest file.

## v1.0.0 — ESM only

**BREAKING:** Pure ESM. Requires **Node.js 20+** and `"type": "module"` in the host project's `package.json`. No CommonJS build.

- All sources moved from `require` / `module.exports` to `import` / `export default`.
- Static import of `better-sqlite3` in `context.js` (no more runtime `require(sqlName)`).
- Environment config files and migration snapshot files load via `fs.readFileSync` + `JSON.parse` instead of `require()` — `context.env()` stays synchronous.
- User-authored migration files load via `await import(pathToFileURL(file).href)`. The CJS `Module.prototype.require` aliasing hook is gone; host projects must install `masterrecord` as a local dependency.
- `Migrations/migrationTemplate.js` emits ESM migrations only.
- `context.js` exports the default class plus named error classes (`ContextError`, `ConfigurationError`, `DatabaseConnectionError`, `EntityValidationError`).
- `Cache/QueryCache.js` cleanup timer is `.unref()`'d so it no longer keeps the event loop alive.
- Lint / format configs migrated to flat ESM (`eslint.config.js`, `prettier.config.js`).
- Test suite rewritten on `node --test`.

### Upgrading

1. Node 20 or newer.
2. `"type": "module"` in your `package.json`.
3. `require('masterrecord/…')` → `import X from 'masterrecord/…'`.
4. `module.exports = MyContext` → `export default MyContext`.
5. Add `.js` extensions to all relative imports (ESM requires explicit extensions).
6. Regenerate migration files (or update the top/bottom): `import masterrecord from 'masterrecord';` … `export default <Name>;`.

# MasterRecord Migrations Guide

Complete guide for database migrations and seed data with MySQL, SQLite, and PostgreSQL.

> **ESM only.** MasterRecord v1.0+ is a pure ESM package. Every example below uses `import`/`export default` syntax. Your host project must have `"type": "module"` in its `package.json`.

## Table of Contents
- [Overview](#overview)
- [Quick Start](#quick-start)
- [Database Support](#database-support)
- [Creating Migrations](#creating-migrations)
  - [Schema methods](#schema-methods)
  - [Row guards](#row-guards-refusing-writes-declaratively-createguard--dropguard)
  - [Reading the schema](#reading-the-schema-ctxdatabase)
  - [Full-text search indexes](#full-text-search-indexes)
  - [Indexes](#indexes)
  - [Partial indexes](#partial-indexes-a-declarative-where-1430)
- [Reliability & observability](#reliability--observability)
- [Seed Data](#seed-data)
- [Migration Commands](#migration-commands)
  - [From code](#from-code)
- [Examples](#examples)

## Overview

MasterRecord migrations let you:
- Create and modify database tables from code-first entity definitions
- Track schema changes over time with automatic snapshots
- Seed initial or test data with idempotent inserts
- Roll back changes when needed
- Work consistently across MySQL, SQLite, and PostgreSQL

## Quick Start

### 1. Set up your context

```javascript
// app/models/AppContext.js
// Name the file after the context class so `masterrecord enable-migrations AppContext`
// can find it (the CLI resolves the context by file name: *AppContext.js).
import context from 'masterrecord/context';
import User from './User.js';
import Post from './Post.js';

class AppContext extends context {
    constructor() {
        super();
        this.env('config/environments');
        this.dbset(User);
        this.dbset(Post);
    }
}

export default AppContext;
```

### 2. Enable migrations (one-time)

```bash
masterrecord enable-migrations AppContext
```

This creates a snapshot file at `app/models/db/migrations/appcontext_contextSnapShot.json`.

### 3. Generate a migration

```bash
masterrecord add-migration InitialCreate AppContext
```

MasterRecord diffs the current entity definitions against the snapshot and emits a migration file at `app/models/db/migrations/<timestamp>_InitialCreate_migration.js`.

### 4. Review the generated migration

```javascript
// app/models/db/migrations/1700000000000_InitialCreate_migration.js
import masterrecord from 'masterrecord';

class InitialCreate extends masterrecord.schema {
    constructor(context) {
        super(context);
    }

    async up(table) {
        await this.init(table);
        await this.createTable(table.User);
        await this.createTable(table.Post);
    }

    async down(table) {
        await this.init(table);
        await this.dropTable(table.Post);
        await this.dropTable(table.User);
    }
}

export default InitialCreate;
```

### 5. Apply migrations

```bash
masterrecord update-database AppContext
```

## Database Support

### PostgreSQL
- SERIAL / BIGSERIAL auto-increment
- Native BOOLEAN, UUID, JSONB
- Parameterized queries (`$1`, `$2`, …)
- `ON CONFLICT DO NOTHING` for idempotent seeds

### MySQL
- `AUTO_INCREMENT` primary keys
- TINYINT for booleans (0/1)
- JSON column type
- `INSERT IGNORE` for idempotent seeds

### SQLite
- `AUTOINCREMENT` primary keys
- INTEGER for booleans (0/1)
- `INSERT OR IGNORE` for idempotent seeds

## Creating Migrations

Migration files are classes that extend `masterrecord.schema`. They must implement `async up(table)` and `async down(table)` methods. Always call `await this.init(table)` first inside each method, and `await` every other call.

### Schema methods

| Method | Description |
|---|---|
| `createTable(table.User)` | Create the table with its indexes and foreign keys. A table that exists goes to `syncTable()` |
| `dropTable(table.User)` / `renameTable({ tableName, newName })` | Drop or rename a table |
| `addColumn({ tableName, name, type, nullable, unique, default, defaultSql, check, checkName, computedSql, computedStored })` / `dropColumn({ tableName, name })` | Add or drop a column |
| `renameColumn({ tableName, name, newName })` | Rename a column and keep its data |
| `alterColumn({ tableName, table: { name, type, nullable, unique, default, defaultSql } })` | [Change a column](#modifying-columns). Its `check()` stays |
| `addCheck({ tableName, name, check, checkName })` / `dropCheck({ tableName, name, check, checkName })` | [Add or drop a rule](#changing-a-rule-addcheck-and-dropcheck) of a table that exists (1.60.3) |
| `dropNotNull({ tableName, name })` | [Make a column optional in place](#making-a-column-optional-in-place-dropnotnull) |
| `createIndex({ tableName, columnName, indexName, unique, where })` / `dropIndex({ tableName, indexName })` | [An index](#indexes) on one column |
| `createCompositeIndex({ tableName, columns, indexName, unique, where })` / `dropCompositeIndex({ tableName, indexName })` | An index on more than one column |
| `createFullTextIndex()` / `dropFullTextIndex()` / `rebuildFullTextIndex()` | [Full-text search](#full-text-search-indexes) |
| `createGuard()` / `dropGuard()` | [Row guards](#row-guards-refusing-writes-declaratively-createguard--dropguard) |
| `addForeignKey({ tableName, column, refTable, refColumn, onDelete, name })` / `dropForeignKey({ tableName, column, name, withIndex })` | [A foreign key](#foreign-keys-addforeignkey-and-dropforeignkey) of a table that exists (on SQLite since 1.61.0) |
| `seed(tableName, row)` / `bulkSeed(tableName, rows)` | [Seed data](#seed-data) |
| `syncTable(table.User)` | [Make a table that exists follow the model](#a-table-that-is-there-already-synctable) |
| `createDatabase()` | Create the database when it is missing; `init()` does this already |
| `context.execute(sql, params)` | SQL of your own |

### Creating a table

```javascript
import masterrecord from 'masterrecord';

class CreateUsers extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.createTable(table.User);
    }

    async down(table) {
        await this.init(table);
        await this.dropTable(table.User);
    }
}

export default CreateUsers;
```

### Adding columns

```javascript
import masterrecord from 'masterrecord';

class AddPhoneToUser extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.addColumn({
            tableName: 'User',
            name: 'phone_number',
            type: 'string',
            nullable: true,
        });
    }

    async down(table) {
        await this.init(table);
        await this.dropColumn({ tableName: 'User', name: 'phone_number' });
    }
}

export default AddPhoneToUser;
```

Without `nullable: true` the column is NOT NULL, and a table that holds rows refuses that unless there is also a `default`.

`default` takes what the class says: text, a number, a boolean, a `Date`, and for a `json` column an object or a list (1.61.0). On MySQL, `text`, `json` and the date types take one too (1.61.0).

### Modifying columns

```javascript
import masterrecord from 'masterrecord';

class MakeAgeRequired extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.alterColumn({
            tableName: 'User',
            table: { name: 'age', type: 'integer', nullable: false, default: 0 },
        });
    }

    async down(table) {
        await this.init(table);
        await this.alterColumn({
            tableName: 'User',
            table: { name: 'age', type: 'integer', nullable: true },
        });
    }
}

export default MakeAgeRequired;
```

Say all of the column again. What you leave out goes: a `default`, `defaultSql` or `computedSql` (on PostgreSQL a default since 1.60.3). `add-migration` writes them all. The `check()` of the
column stays; [`addCheck()` and `dropCheck()`](#changing-a-rule-addcheck-and-dropcheck) change that. A new default is for new rows: those that are there keep their values. Only when the column becomes required
do the rows without a value get it, as Entity Framework does (1.61.0 on MySQL and PostgreSQL; before, the migration stopped).

To change only the type, give the name and the type and nothing else: `{ name: 'age', type: 'bigint' }`. All the rest stays as it is, on every database (1.61.0).

**`unique`** that you do not mention stays as it is. `unique: true` makes the column unique, and `unique: false` takes that away again, on every database (1.60.3). It takes away what `unique()` made,
not an index of `createIndex()`; when such a one keeps the column unique, the log says so. A column with a value in more than one row cannot become unique. The migration then stops and says how many
values that are, and no row is changed or removed. `NULL` may be in many rows.

**On SQLite** the table is made again with the column as you give it, and everything else as it was (1.60.3; before, all of it came from the class, so `down()` changed nothing). The rebuild keeps the rows, the table's indexes and triggers, and the foreign keys, triggers and views of other tables that name it (1.60.2).
It is all or nothing: when a unique index does not fit the new values, the migration stops and the table is as it was. Inside a transaction of your own, a table that others point at is refused:
SQLite does not let go of the foreign keys there, and would delete the rows that point at it.

**A computed column** gets another expression with `computedSql`, and its values are worked out again. PostgreSQL 16 cannot change one in place, so there the column is dropped and added again, with
its indexes, rules and foreign keys (1.60.3). It becomes the last column of its table. An ordinary column that becomes a computed one loses its values, and `down()` cannot bring them back.

### Changing a rule: `addCheck` and `dropCheck`

When a `check()` in the class changes, comes or goes, `add-migration` writes these two (1.60.3). They work on every database:

```javascript
async up(table) {
    await this.init(table);
    await this.dropCheck({ tableName: 'Order', name: 'qty', check: 'qty > 0' });
    await this.addCheck({ tableName: 'Order', name: 'qty', check: 'qty > 0 AND qty < 100', checkName: 'ck_order_qty' });
}
```

- `name` is the column that has the rule, and `checkName` the name of the rule itself. With a `checkName`, `dropCheck()` needs no more than that and `tableName`.
- A rule without a name gets one from MySQL and PostgreSQL, and they keep it in words of their own. `dropCheck()` finds it by what it says: its columns, values and comparisons, and their order. When more than one
  rule fits, it stops and asks for `checkName`. A rule that the table does not have is skipped, and the log says so.
- `addCheck()` skips a rule that the table has already. It fails when a row breaks the rule: correct the rows first.
- SQLite makes the table again for each of them, as `alterColumn()` does.

### Foreign keys: `addForeignKey` and `dropForeignKey`

A `belongsTo()` that comes to a class, goes from it, or gets another `onDelete` changes the foreign key too, and `add-migration` writes these calls (1.61.0). They work on every database:

```javascript
await this.addForeignKey({ tableName: 'Post', column: 'author_id', refTable: 'User', onDelete: 'SET NULL' });
await this.dropForeignKey({ tableName: 'Post', column: 'author_id', withIndex: true });
```

- `onDelete` is `'CASCADE'` when you leave it out, or `'SET NULL'`, `'RESTRICT'` or `'NO ACTION'`. `refColumn` is `id` when you leave it out.
- `addForeignKey()` also gives the column an index, which a deleted parent needs to find its children. It skips a foreign key that the column has already. It stops when a row points at a parent that does not
  exist, says how many there are, and changes nothing.
- `dropForeignKey()` finds the key by its column, whatever it is called, or by its `name`. The column stays with its values. `withIndex: true` also takes the index that came with the key.
- To give a key another `onDelete`, drop it and add it again.
- SQLite makes the table again for each of them, as `alterColumn()` does.

### A table that is there already: `syncTable`

`createTable()` of a table that exists, and `syncTable()`, make it follow its class (1.61.0 as described here):

- A column that is missing comes, with its default, its foreign key and its indexes.
- A column that is there gets the default of the class and is optional or required as the class says. The rows without a value get the default first. When a row still has none, PostgreSQL leaves the column
  optional and says so in the log, SQLite writes `0` or an empty text, and MySQL stops with an error.
- The type changes on SQLite, and on MySQL when something else about the column changes too. PostgreSQL keeps it, and a column whose
  type cannot hold the default of the class gets none: the log says so. Use `alterColumn()` for a type.
- A default that the class does not have goes.
- A column that the class does not have stays, with its values. Before 1.61.0 SQLite dropped it when it had to make the table again.
- Rules, indexes and foreign keys of columns that are there stay as they are, and so does the expression of a computed column.
  A `check()` that the class has and the table has not is named in the log (1.62.0); `addCheck()` adds it.

### Making a column optional in place: `dropNotNull`

`alterColumn` restates the whole column (on PostgreSQL it also sets the type, and on SQLite it makes the table
again). To only relax NOT NULL — for example on a legacy column the model no longer declares — use `dropNotNull`:

```javascript
class AppTokenLegacyCredentials extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.dropNotNull({ tableName: 'OidcClient', name: ['client_secret_hash', 'client_secret_salt'] });
    }
}
```

- **Changes only the NOT NULL requirement.** The column's type, default, collation/charset, comment, generated
  expression and data stay, and so does every other column, index, trigger, foreign key and child row. The column does
  not need to be on any model: the live table is read.
- **Re-runnable.** A column that is already nullable, or does not exist (nor its table), is skipped. The call returns
  `{ tableName, changed: [...], skipped: [{ name, reason }], method }` and logs one line (unless
  `MR_SILENT_MIGRATIONS=true`). A primary-key column is refused.
- **PostgreSQL:** `ALTER TABLE … ALTER COLUMN … DROP NOT NULL`, all the named columns in one statement.
- **MySQL:** `MODIFY COLUMN` with the column's own definition from `SHOW CREATE TABLE`, `NOT NULL` replaced by `NULL`.
  information_schema is compared before and after; if anything but the nullability moved, the original definition is
  put back and the call throws.
- **SQLite:** `ALTER TABLE … ALTER COLUMN … DROP NOT NULL` where the SQLite library has it (3.53 and later;
  better-sqlite3 13 ships 3.53). With an older library the documented no-rewrite procedure is used
  (sqlite.org/lang_altertable.html, "making other kinds of table schema changes"): the table's CREATE text is edited in
  `sqlite_schema` under `writable_schema`, `schema_version` is bumped and the table is integrity-checked, all in one
  transaction (a savepoint inside the migration's). No row is copied and no table is dropped, so `ON DELETE CASCADE`
  children are never emptied. A definition the editor does not recognise is refused, not guessed at. To force one way,
  pass `sqliteMethod: 'alter'` or `'schema-edit'`.

### Schema operations from a script or test

A schema instance does not need the migration runner. `init({})` (or no `init` at all) is enough; `dropColumn`,
`alterColumn`, `dropNotNull`, `createIndex`, `dropIndex`, `renameColumn`, `renameTable`, `createTable`, `dropTable`,
`createGuard`/`dropGuard` and the full-text index operations run against the context's database:

```javascript
class Script extends masterrecord.schema {}
const s = new Script(AppContext);
await s.init({});
await s.dropColumn({ tableName: 'OidcClient', name: 'client_secret_salt' });
```

Before 1.41, `dropColumn` and `alterColumn` logged "Must call the addTable function." and did nothing unless `init` was
given the runner's table object. Now an operation either works or throws: a missing argument, or a context with no
database configured, is an error.

### Row guards: refusing writes declaratively (`createGuard` / `dropGuard`)

A row guard refuses an insert, update or delete (1.43.0) with an error, decided by a small declarative condition on
the row: the new row of an insert or update, the old row of a delete. It is
compiled to each engine's trigger; no SQL text is accepted from you (names are checked identifiers, values are quoted
literals).

```javascript
// Refuse a Workspace row of an organization that has a DeletedOrganization row, unless it is being marked deleted.
await this.createGuard({
    tableName: 'Workspace', name: 'vf_deleted_org_guard', on: ['insert', 'update'],
    refuseWhen: { all: [
        { exists: { tableName: 'DeletedOrganization', match: { organization_id: 'organization_id' } } },
        { column: 'status', notEquals: 'deleted' },
    ] },
    message: 'Organization deleted',
});
await this.dropGuard({ tableName: 'Workspace', name: 'vf_deleted_org_guard' });

// Refuse every insert (a test that makes writes fail on purpose).
await schema.createGuard({ tableName: 'WorkspaceMessage', name: 'no_inserts', on: ['insert'], refuseWhen: true, message: 'disk full' });
```

`refuseWhen` is `true` (always) or a condition about the new row:

| Condition | Means |
|---|---|
| `{ column, equals: v }` / `{ column, notEquals: v }` | `NEW.column = v` / `<> v`; `v` is a string, finite number or boolean. SQL rules: a NULL column matches neither |
| `{ column, greaterThan: v }`, `atLeast`, `lessThan`, `atMost` | `>`, `>=`, `<`, `<=` (1.62.0) |
| `{ column, in: [v, …] }` / `{ column, notIn: [v, …] }` | `NEW.column [NOT] IN (…)`; a NULL column matches neither (1.62.0) |
| `{ column, isNull: true \| false }` | `NEW.column IS [NOT] NULL` |
| `{ exists: { tableName, match: { theirColumn: 'newRowColumn' } } }` | a row of `tableName` matches on every pair; `notExists` for none |
| `{ all: [...] }` / `{ any: [...] }` / `{ not: cond }` | AND / OR / NOT |

`on` names the writes to refuse: `'insert'`, `'update'`, `'delete'` (1.43.0). Without `on` the guard holds for all three. In a delete the condition reads
the old row (`OLD`): `createGuard({ tableName: 'Proof', name: 'proof_keep_decided', on: ['delete'], refuseWhen:
{ column: 'status', equals: 'approved' }, message: 'An approved proof stays' })`. The message (at most 128 characters, MySQL's limit) is the message of the
error the refused statement throws, through `insert()`, `add()` + `saveChanges()`, `executeUpdate()` and tracked updates
alike: SQLite `SQLITE_CONSTRAINT_TRIGGER`, MySQL errno 1644 / SQLSTATE 45000, PostgreSQL `P0001`.

| Engine | What `createGuard` makes |
|---|---|
| SQLite | triggers `<name>_insert`, `<name>_update`, `<name>_delete`: `BEFORE … WHEN <cond> BEGIN SELECT RAISE(ABORT, <message>); END` |
| MySQL | triggers `<name>_insert`, `<name>_update`, `<name>_delete`: `BEFORE … FOR EACH ROW BEGIN IF <cond> THEN SIGNAL SQLSTATE '45000' …; END IF; END` (sent over the text protocol: MySQL refuses trigger DDL as a prepared statement) |
| PostgreSQL | function `<name>()` and trigger `<name>`: `BEFORE INSERT OR UPDATE OR DELETE … FOR EACH ROW` (the events named), the condition over `NEW` or, for a delete, `OLD` (`TG_OP`), `RAISE EXCEPTION USING MESSAGE = …` |

`createGuard` replaces a guard of the same name (its triggers are dropped first, so a changed `on` leaves nothing behind)
and refuses a table that does not exist. `dropGuard` drops what `createGuard` made and does nothing when it is not there.
Triggers written by hand with these names are replaced or dropped the same way: SQLite trigger names ignore case, so a
guard named `g` also replaces `g_INSERT`.

### Partial indexes: a declarative `where` (1.43.0)

`createIndex` and `createCompositeIndex` take `where` as a condition over the indexed row, in the row-guard language
without `exists`/`notExists`. masterrecord checks the names and quotes the values; SQLite and PostgreSQL get a partial
index, MySQL (which has none) throws.

```javascript
await this.createIndex({ tableName: 'OrgCredit', columnName: 'idempotency_key', indexName: 'idx_org_credit_idem',
    unique: true, where: { column: 'idempotency_key', isNull: false } });
await this.createCompositeIndex({ tableName: 'Run', indexName: 'ix_run_open', columns: ['organization_id'],
    where: { all: [{ column: 'status', notEquals: 'done' }, { not: { column: 'archived', equals: true } }] } });
```

A composite index's columns may name a sort order and a collation per key:
`columns: ['room_id', { column: 'updated_at', order: 'desc' }, { column: 'title', collation: 'NOCASE' }]` (collation on
SQLite and PostgreSQL; MySQL indexes use the column's collation and refuse one).

`ctx.database.listIndexes()` then reports `partial: true` and the engine's normalized `predicate` text
(`(idempotency_key IS NOT NULL)` on PostgreSQL, the WHERE as written on SQLite). A string `where` is still passed on
unchanged for older migrations; it is SQL text, so new code uses the condition.

The same `where` works on an index that the context or the entity class declares (1.55.0). Before, `createTable()` and `ensureCreated()` made such an index
without it, so a unique one held for all rows; a table that has it keeps it until a migration drops it and makes it again.

### An index over what a row counts as (1.62.0)

A key of `createCompositeIndex()`, `compositeIndex()` and `static compositeIndexes` may be more than a column:

```javascript
await this.createCompositeIndex({ tableName: 'Tag', indexName: 'ux_tag_name', unique: true, columns: [
    { column: 'tenant_id', ifNull: 0 },                        // COALESCE(tenant_id, 0)
    { column: 'matter_id', ifNull: [{ column: 'person_id' }, 0] },   // the first of them that has a value
    { column: 'name', lower: true },                           // lower(name)
] });
```

- `ifNull` takes a text, a finite number, a boolean, `{ column }`, or a list of them with the value last. Give a value
  of the column's type that no row has: in a unique index a row without a value and a row with that value are the same.
- `lower` works together with `ifNull`. `order` and `collation` may stand beside them.
- A query uses such an index when its condition has the same expression. For a unique rule that does not matter.
- MySQL needs 8.0.13 or newer. It refuses an expression that names an `AUTO_INCREMENT` column or gives a `text()`; a `string()` is fine.
- When a column that an expression names is dropped, the index goes with it. When it is renamed, the index follows.
- `ctx.database.listIndexes()` reports such a key as `{ column: null, …, expression: 'lower(name)' }`, in the words of the
  database; `columns` has only the keys that are a column.

### Reading the schema (`ctx.database`)

| Call | Answer |
|---|---|
| `listTables()` | base tables, sorted |
| `listRelations()` / `listViews()` / `relationKind(name)` (1.43.0) | `[{ name, kind }]` with kind `table`, `view`, `materialized view`, `foreign table`; view names; one kind or null |
| `listRoutines()` / `listTypes()` (1.43.0) | stored functions and procedures; PostgreSQL enums, domains, ranges (extension members left out) |
| `tableExists(name)` | a base table of that name (a view is not one, 1.43.0) |
| `getColumns(table)` | `[{ name, type, nullable, primaryKey, default, rawDefault, maxLength }]` (the last four 1.43.0) |
| `listIndexes(table?)` | `[{ name, table, unique, columns, keys, partial, predicate, valid, ready, origin }]` (primary keys left out; `keys` and later 1.43.0) |

An inline `.unique()` is listed on every engine, under a different name on each (SQLite `sqlite_autoindex_<table>_<n>`,
PostgreSQL `<table>_<column>_key`, MySQL the column's name): match it by table and columns, and `origin: 'constraint'`
on SQLite and PostgreSQL. `keys[i]` is `{ column, order: 'asc' | 'desc', collation, prefixLength }`.

### Full-text search indexes

Create and drop portable FTS indexes. Each engine emits its native equivalent — FTS5 virtual table + triggers on SQLite, `tsvector` column + GIN index + maintenance trigger on PostgreSQL, `FULLTEXT INDEX` on MySQL.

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

`createFullTextIndex(info)` accepts:
- `tableName` (string, required)
- `columns` (string[], required) — columns to index. A search may look in some of them; on PostgreSQL that is quickest with the first three, and MySQL needs [an index for each choice](FULL_TEXT_SEARCH.md#searching-some-of-the-columns) (1.56.0)
- `indexName` (string, optional) — overrides the generated name (`idx_<table>_fts`)
- `config` (string, optional) — Postgres-only `to_tsvector` config (defaults to `'english'`). Use `'simple'` when you search with `prefix: true` (1.52.0)

**Rows that were there before the index (1.43.0).** On SQLite the FTS5 index made on a table that already holds rows
finds only rows written afterwards. `rebuildFullTextIndex` indexes what the table holds, idempotently:

```javascript
await this.createFullTextIndex({ tableName: 'Document', columns: ['title', 'content'] });
await this.rebuildFullTextIndex({ tableName: 'Document', columns: ['title', 'content'] });
```

SQLite runs FTS5 `'rebuild'`; PostgreSQL recomputes the tsvector column from `columns` (required there) and `config`,
as creation does. Without `config` it keeps the one of the index, and it brings an index made before 1.56.0 up to date:
[a search in some of its columns](FULL_TEXT_SEARCH.md#searching-some-of-the-columns) is then quick too. MySQL needs nothing (a FULLTEXT index covers existing rows) and does nothing.

Runtime querying uses the matching `.search({ in, query })` dbset method — see [FULL_TEXT_SEARCH.md](FULL_TEXT_SEARCH.md) for engine-specific query syntax and ranking caveats.

### Renaming columns

```javascript
import masterrecord from 'masterrecord';

class RenameUsernameColumn extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.renameColumn({ tableName: 'User', name: 'username', newName: 'user_name' });
    }

    async down(table) {
        await this.init(table);
        await this.renameColumn({ tableName: 'User', name: 'user_name', newName: 'username' });
    }
}

export default RenameUsernameColumn;
```

### Indexes

```javascript
import masterrecord from 'masterrecord';

class AddIndexes extends masterrecord.schema {
    async up(table) {
        await this.init(table);

        // Single-column index (add `unique: true` for a unique index)
        await this.createIndex({ tableName: 'User', columnName: 'email', indexName: 'idx_user_email', unique: true });

        // Composite index
        await this.createCompositeIndex({ tableName: 'Order', columns: ['organization_id', 'created_at'], indexName: 'idx_org_created' });
    }

    async down(table) {
        await this.init(table);
        await this.dropIndex({ tableName: 'User', indexName: 'idx_user_email' });
        await this.dropCompositeIndex({ tableName: 'Order', indexName: 'idx_org_created' });
    }
}

export default AddIndexes;
```

**Dropping a column that has an index.** `dropColumn()` takes the column's indexes along, and so does a unique index over that column and others (1.59.0 on MySQL).
`add-migration` writes the `dropIndex()` before the `dropColumn()`; in a migration of an older version it comes after it, which works too. `dropIndex()` and
`dropCompositeIndex()` skip an index that is gone. `createIndex()` and `createCompositeIndex()` skip one whose name the table has already (1.60.1 on MySQL).

**A column that a later migration drops or renames.** In a new database `createTable()` makes the table as the class is today. So a column that goes later never comes, and one that gets another
name later has it from the start. A migration in between still names the old column. `alterColumn()`, `renameColumn()`, `addCheck()`, `createGuard()`, `createIndex()` and `createCompositeIndex()` then
skip a column that goes, and the log says which migration drops it; one that is renamed they change under its new name (1.60.2 for indexes that go, 1.60.3 for the rest). `createFullTextIndex()` leaves
the column out, and comes over the others. They find that in the later migrations, in
calls that name everything: `this.dropColumn({ tableName: 'User', name: 'nickname' })`, `this.renameColumn({ tableName: 'User', name: 'nick', newName: 'nickname' })`. Names from a variable are not
found, and neither is a column that only SQL of your own names. Any other column that is missing is an error.

**A column that takes the name of another one.** Add the new column, copy the values, drop the old column and give the new one its name, in one migration or in several. Each step runs as it is
written, on a database with rows and on a new one. In a new database the name at the end is there from the start; `renameColumn()` drops that empty column and the real one takes its place.

```js
await this.addColumn({ tableName: 'Item', name: 'amount_new', type: 'string', nullable: true });
await this.context.execute('UPDATE "Item" SET amount_new = amount');   // MySQL: `Item`
await this.dropColumn({ tableName: 'Item', name: 'amount' });
await this.renameColumn({ tableName: 'Item', name: 'amount_new', newName: 'amount' });
```

**Removing a relation.** When a `belongsTo()` goes from the class, `add-migration` drops its column, for example `author_id`, with the foreign key and the indexes over it (1.60.1; before, the
column stayed). Its values go too, so read the migration before you run it. When the class still declares `author_id` as a column, that column stays with its values, and only the foreign key
goes. The other way round, a relation over a column that is there already gives it a foreign key (both 1.61.0).
A [script](#migration-commands) for SQLite that drops such a column needs SQLite 3.53 (`better-sqlite3` 13); `update-database` does not.

MySQL needs an index for every foreign key. When you drop the last one that a foreign key can use, it first gets an index with the name of the foreign key (1.59.0).
Before, MySQL refused: `Cannot drop index … needed in a foreign key constraint`.

For an index over a part of the rows, such as one default per scope, see [Partial indexes](#partial-indexes-a-declarative-where-1430).

**A class that is gone.** When a class is no longer in the context, `add-migration` names it and writes the `dropTable()` in a comment, because its rows would go too. Take the comment away to drop the table (1.61.0;
before, it said nothing).

### What older versions left out

Some migrations that an older version generated lost something. Databases where they ran stay as they are until you repair them.

**A relation that was added to a table that exists, that went, or that got another `onDelete`**, changed the column but not the foreign key before 1.61.0, and on SQLite and PostgreSQL its column has no index.
Compare the tables with your classes, and say it once more:

```javascript
await this.dropForeignKey({ tableName: 'Post', column: 'author_id' });      // only for another onDelete
await this.addForeignKey({ tableName: 'Post', column: 'author_id', refTable: 'User', onDelete: 'SET NULL' });
```

**A composite index that got other columns, another order, `unique` or `where` under the same name**, stayed as it was before 1.61.0. Drop it with `dropCompositeIndex()` and make it again.

**A `string()` that got a length, or another one**, kept the old one before 1.61.0. The next `add-migration` does not find that one, for its snapshot has the length already. Say the column again with `alterColumn()`; `typeSize` is the length:

```javascript
await this.alterColumn({ tableName: 'User', name: 'email', type: 'string', typeSize: 320, nullable: false });
```

**A `decimal()` column on MySQL** was made without decimals before 1.61.0: 12.5 became 13. Give it a size with `db.decimal(12, 2)` and run `add-migration`. The decimals that were cut off do not come back.

**Rows that `seed()` or `bulkSeed()` gave an id, on PostgreSQL**, did not move the counter of the table before 1.61.0, so that a new row could fail with `duplicate key value`. This moves it:

```sql
SELECT setval(pg_get_serial_sequence('"Role"', 'id'), (SELECT MAX(id) FROM "Role"));
```

**A column added with `defaultSql()`, `check()` or `computed()`** came as an ordinary one before 1.60.2, on every database. A new migration written by hand repairs it:

```javascript
// defaultSql: say the column again
await this.alterColumn({ tableName: 'Order', name: 'placed_at', type: 'datetime', nullable: true, defaultSql: 'CURRENT_TIMESTAMP' });
// computed: the values are worked out again
await this.dropColumn({ tableName: 'Order', name: 'total' });
await this.addColumn({ tableName: 'Order', name: 'total', type: 'integer', nullable: true, computedSql: 'price * qty' });
// check: fails when a row breaks the rule
await this.addCheck({ tableName: 'Order', name: 'qty', check: 'qty > 0', checkName: 'ck_order_qty' });
```

**A `check()` that changed**, and a `computed()` that changed on SQLite and PostgreSQL, stayed as it was before 1.60.3. Say what the class says now:

```javascript
await this.dropCheck({ tableName: 'Order', name: 'qty', check: 'qty > 0' });                      // the old rule
await this.addCheck({ tableName: 'Order', name: 'qty', check: 'qty > 0 AND qty < 100' });         // the one of the class
await this.alterColumn({ tableName: 'Order', name: 'total', type: 'integer', nullable: true, computedSql: 'price * qty' });
```

**A `unique()` that came on PostgreSQL, or went on PostgreSQL and MySQL**, changed nothing before 1.60.3. And **a `default()` or `defaultSql()` that came or went** was not found by `add-migration`,
so databases that were there do not follow the class, while new ones do. Say the column again as the class has it:

```javascript
await this.alterColumn({ tableName: 'User', name: 'email', type: 'string', nullable: true, unique: true });      // or unique: false
await this.alterColumn({ tableName: 'User', name: 'plan', type: 'string', nullable: true, default: 'free' });    // without `default` it goes
```

**A `unique()` column that got another type, on MySQL**, has one more unique index each time, such as `email_2`. `await this.dropIndex({ tableName: 'User', indexName: 'email_2' })` removes it.

**A column that got another type, on SQLite**, before 1.60.2 took the indexes and triggers of its table along. Compare `await ctx.database.listIndexes('Order')` with your class, and make what is missing again with
`createIndex()`, `createCompositeIndex()`, `createGuard()` or `createFullTextIndex()`. Other tables, triggers and views may name a table that is gone. This finds them:

```sql
SELECT type, name FROM sqlite_schema WHERE sql LIKE '%_temp_alter_column_update%';
```

If it finds any, make a backup and rename the table that got the new type there and back. Everything that names it follows:

```sql
BEGIN;
PRAGMA legacy_alter_table = ON;
ALTER TABLE "Order" RENAME TO "_temp_alter_column_update";
PRAGMA legacy_alter_table = OFF;
ALTER TABLE "_temp_alter_column_update" RENAME TO "Order";
COMMIT;
```

When the second rename fails, run `ROLLBACK`: the error names a trigger or view that was made later. Drop it, do this again, and make it again.

### Removing a migration (EF `migrations remove`)

```bash
masterrecord remove-migration AppContext          # deletes the latest migration file (must be pending)
masterrecord remove-migration AppContext --force  # applied? revert it (down, transactional) first, then delete
```

Like Entity Framework, a migration that has already been applied to the database is refused unless `--force`, which runs its `down()` in its own transaction (via the same atomic step as `update-database`), removes its tracking row, and then deletes the file.

The snapshot goes back to what it was before the migration, so the next `add-migration` finds the changes again (1.58.0). For that, `add-migration` writes the difference in a comment on the last line of the migration's file: leave it there. A migration written by an older version has no such line. The command then says so; put `<contextname>_contextSnapShot.json` back from version control before you generate the migration again.

## Reliability & observability

Migrations are designed to fail loudly and be observable — there are no silent no-ops:

- **Generated migrations are self-contained.** `add-migration` bakes the full column spec into each `addColumn`/`dropColumn` (`await this.addColumn({ tableName, name, type, … })`), so a migration replays deterministically on every database regardless of how far the committed snapshot has advanced.
- **Idempotent column ops.** `addColumn` skips if the column already exists (symmetric with `dropColumn`'s skip-if-gone and `createTable`'s `IF NOT EXISTS`), so re-running a migration — or applying one to a database that already has part of the schema — is safe. The existence check uses live introspection, which throws on a real error, so a genuine failure still aborts loudly. `dropIndex` and `dropCompositeIndex` skip an index that is gone (on MySQL since 1.59.0), and so does `dropFullTextIndex` (on MySQL since 1.60.3). In a new database a step on a column that [a later migration drops or renames](#indexes) is skipped or uses the new name (1.60.3).
- **`down()` undoes the indexes too.** The generated `down()` drops the indexes that `up()` made and makes those again that it dropped (1.55.0).
- **Loud failures.** `addColumn`/`dropColumn`/`alterColumn`/`addCheck`/`dropCheck`/`dropNotNull` and the index operations throw on an incomplete operand or a context with no database; introspection (`tableExists`/`getTableInfo`) throws on a real error instead of masquerading as “table absent”; MySQL throws on partial-index `where`. A failed step aborts the migration rather than marking it applied.
- **Observable DDL.** Every statement run by a migration is logged as `[masterrecord:migration] …`, **including in production**. Set `MR_SILENT_MIGRATIONS=true` to suppress it.

## Seed Data

### Single-row seeding

```javascript
import masterrecord from 'masterrecord';

class SeedRoles extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.createTable(table.Role);

        await this.seed('Role', { name: 'Admin', description: 'Administrator role' });
        await this.seed('Role', { name: 'User', description: 'Regular user role' });
    }

    async down(table) {
        await this.init(table);
        await this.dropTable(table.Role);
    }
}

export default SeedRoles;
```

### Bulk seeding (preferred)

```javascript
import masterrecord from 'masterrecord';

class SeedUsers extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.createTable(table.User);

        await this.bulkSeed('User', [
            { name: 'Alice', email: 'alice@example.com', age: 25 },
            { name: 'Bob', email: 'bob@example.com', age: 30 },
            { name: 'Charlie', email: 'charlie@example.com', age: 35 },
        ]);
    }

    async down(table) {
        await this.init(table);
        await this.dropTable(table.User);
    }
}

export default SeedUsers;
```

Seeds are idempotent — re-running a migration won't create duplicate rows, because MasterRecord emits the database-native "insert or ignore" form (`INSERT OR IGNORE`, `INSERT IGNORE`, or `ON CONFLICT DO NOTHING`). This requires a unique constraint or primary key on the target table. On SQLite and MySQL the same form also leaves out, without an error, a row that breaks another rule, such as NOT NULL.

A row may have an id of its own; on PostgreSQL the counter of the table then moves on, so that the next row gets a free one (1.61.0). An object or a list is written as JSON.

Rows of one `bulkSeed()` may have different columns: a column that a row leaves out gets its default (1.55.0). Rows next to each other with the same columns go in one INSERT, so sort them that way when there are many.

Seeds declared on the context (`this.dbset(Role).seed([...])`) are written into the migrations that `add-migration` generates, see [Automatic seed data](../readme.md#automatic-seed-data).

### Conditional seeding by database

```javascript
import masterrecord from 'masterrecord';

class SeedSettings extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.createTable(table.Setting);

        if (this.context.isPostgres) {
            await this.seed('Setting', { key: 'postgres_feature', value: 'enabled' });
        }
        if (this.context.isMySQL) {
            await this.seed('Setting', { key: 'mysql_feature', value: 'enabled' });
        }
    }

    async down(table) {
        await this.init(table);
        await this.dropTable(table.Setting);
    }
}

export default SeedSettings;
```

## Migration Commands

```bash
# Enable migrations for a context (creates snapshot)
masterrecord enable-migrations <ContextName>

# Generate a new migration from a diff of current entities vs snapshot
masterrecord add-migration <MigrationName> <ContextName>

# Apply all pending migrations
masterrecord update-database <ContextName>

# Undo the latest migration: run its down() and remove its record
masterrecord update-database-down <ContextName>

# Operate on every context in the project at once
masterrecord enable-migrations-all
masterrecord add-migration-all <MigrationName>
masterrecord update-database-all

# Inspect without changing anything
masterrecord migrations-status <ContextName>     # applied (with timestamps) vs pending
masterrecord script <ContextName> [-o file.sql]  # SQL for pending migrations, NOT applied (DBA review)
masterrecord script <ContextName> --no-transactions  # the same without a transaction around each migration
masterrecord get-migrations <ContextName>        # the migration files

# Delete the latest migration, see "Removing a migration"
masterrecord remove-migration <ContextName> [--force]

# Create or drop the database without migrations
masterrecord ensure-created <ContextName>        # database and all tables, when it has no table yet
masterrecord ensure-deleted <ContextName> --force  # drops the database and all its data
masterrecord ensure-database <ContextName>       # only the empty database (MySQL and PostgreSQL)

# Record a migration as applied without running it (a database that already has the tables)
masterrecord baseline <ContextName> <MigrationName>
masterrecord baseline <ContextName> --all

# Override the connection for one run (JSON, optionally keyed by context name)
masterrecord update-database <ContextName> --connection '{"type":"sqlite","connection":"./tmp/"}'
```

Short names: `em` enable-migrations, `am` add-migration, `ud` update-database, `udd` update-database-down, `ms` migrations-status, `gm` get-migrations,
`rm` remove-migration, `ec` ensure-created, `edel` ensure-deleted, `ed` ensure-database, `ema`, `ama` and `uda` for the three `-all` commands.
`masterrecord --version` prints the version, `masterrecord --help` the list.

What to know before you use some of them:

- `script` starts from the tables of the connected database, and each migration continues from what the ones before it leave. Connect to a database in the same state as the one the SQL is for; for a new one that is an empty database (1.58.0). It changes nothing: what a migration writes with `seed()`, `this.context.execute()` or the model goes into the script, with its values in place (1.58.0; before, it was really written). A row added through the model without its key cannot be scripted, because only the database gives the key: use `seed()`. Statements that a migration sends through the raw driver, `this.context.db`, are not caught. `--idempotent` wraps each migration in a check; only PostgreSQL has it.
- Run a script so that it stops at the first error: `sqlite3 -bail app.db < file.sql`, or `psql -v ON_ERROR_STOP=1 -f file.sql`. The script says so in its first lines. Also without that, a migration that fails is
  taken back as a whole, is not recorded, and none after it runs (1.61.0; before, the shell went on and the migration counted as applied). `--no-transactions` leaves that out, for a tool that has a transaction of its own.
  MySQL cannot take a `CREATE` or `ALTER` back: its client stops at the first error by itself.
- `update-database-target <migrationFileName>` (`udt`) only goes back: it reverts the newer migrations and their records, and applies nothing (1.55.0; before, it kept the records). [`ctx.database.migrate(name)`](#from-code) goes both ways.
- `update-database-restart` (`udr`) takes every applied migration back, newest first, and applies them all again. The rows in their tables are gone, so it asks for `--force` (1.58.0; before, it ran every `up()` once more and recorded nothing).

Each migration is applied **atomically** (its DDL and its tracking-table row commit or roll back together) on SQLite and PostgreSQL; MySQL DDL implicitly commits, so a failed MySQL migration may leave earlier statements of that migration applied — re-run after fixing. A generated migration for a removed+added column with the same definition carries a `// POSSIBLE RENAME` advisory with the `renameColumn(...)` call to use instead of the data-destroying drop+add (like EF, renames are never guessed).

`update-database` applies **every pending migration** in timestamp order (not
just the latest file) and records each after it succeeds, so re-running it is a
no-op. `update-database-all` does the same for **every context in the project**:
it applies all pending migrations per context, records each, isolates each
context's database connection, prints a per-context summary of what was applied,
and **exits non-zero if any context fails** — so a deploy or CI step detects a
partial failure instead of it passing silently.

### From code

```javascript
import AppContext from './app/models/AppContext.js';

const db = new AppContext();
const files = { migrationsPath: 'app/models/db/migrations' };

await db.database.getPendingMigrations();           // file names that did not run yet
await db.database.migrate(undefined, files);        // apply all: { applied: [...], reverted: [...], targetMigration }
await db.database.migrate('InitialCreate', files);  // go up or down to this migration
await db.database.migrate('0', files);              // undo all
await db.close();
```

Without `migrationsPath`, masterrecord looks for the snapshot of the context under the working directory.

`getMigrations()`, `getAppliedMigrations()` and `getAppliedMigrationRows()` list migrations, `baseline(name)` records one without running it,
`generateMigrationScript({ from, to, idempotent })` returns `{ sql, … }`, and `hasPendingModelChanges()` tells whether the model changed since the last
migration, which is a good check in CI.

### When an update stops halfway

A migration that fails is taken back as a whole on SQLite and PostgreSQL, and those before it stay. Correct it and run `update-database` again: it goes on from there, also in a new database, where
`createTable()` made the tables as the classes are today (1.61.0; before, a rename in a later migration then failed, and you had to begin with an empty database). To know what the first run
made, masterrecord keeps a small table `_masterrecord_migrations_run` until the last migration has run.

### Two kinds of migration state

There are two distinct pieces of state — don't confuse them:

- **`<contextname>_contextSnapShot.json`** is the **schema baseline** used for
  *diffing*: `add-migration` compares your current entities against it to emit
  the next delta migration, then rewrites it.
- **The `_masterrecord_migrations` table** (created lazily in each database on
  first apply) records **which migrations have already run**. `update-database`
  and `update-database-all` consult it to compute the pending set and to stay
  idempotent on re-runs.

> **Migrations are DDL-only.** The migration DSL describes schema — create/alter/
> drop tables and columns. For a **data backfill**, write raw SQL inside the
> migration's `up()` (e.g. `await this.context.execute("UPDATE ...")`) and test the run
> against a **copy of your dev database** first — a backfill is not automatically
> idempotent the way the generated DDL is.

## Examples

### Example: E-commerce schema

```javascript
// app/models/db/migrations/1700000000000_CreateECommerce_migration.js
import masterrecord from 'masterrecord';

class CreateECommerce extends masterrecord.schema {
    async up(table) {
        await this.init(table);

        await this.createTable(table.User);
        await this.createTable(table.Category);
        await this.createTable(table.Product);
        await this.createTable(table.Order);
        await this.createTable(table.OrderItem);

        await this.bulkSeed('Category', [
            { name: 'Electronics', slug: 'electronics' },
            { name: 'Clothing', slug: 'clothing' },
            { name: 'Books', slug: 'books' },
        ]);

        await this.seed('User', {
            name: 'Admin',
            email: 'admin@shop.com',
            role: 'admin',
        });

        await this.bulkSeed('Product', [
            { name: 'Laptop', price: 999.99, category_id: 1, stock: 50 },
            { name: 'T-Shirt', price: 19.99, category_id: 2, stock: 200 },
        ]);
    }

    async down(table) {
        await this.init(table);
        await this.dropTable(table.OrderItem);
        await this.dropTable(table.Order);
        await this.dropTable(table.Product);
        await this.dropTable(table.Category);
        await this.dropTable(table.User);
    }
}

export default CreateECommerce;
```

### Example: Multi-database-aware migration

```javascript
import masterrecord from 'masterrecord';

class AddUserPreferences extends masterrecord.schema {
    async up(table) {
        await this.init(table);

        // Native JSONB on PostgreSQL, text on the others
        await this.addColumn({
            tableName: 'User',
            name: 'preferences',
            type: this.context.isPostgres ? 'jsonb' : 'text',
            nullable: true,
        });

        await this.seed('User', {
            name: 'Demo User',
            email: 'demo@example.com',
            preferences: JSON.stringify({ theme: 'light', notifications: true, language: 'en' }),
        });
    }

    async down(table) {
        await this.init(table);
        await this.dropColumn({ tableName: 'User', name: 'preferences' });
    }
}

export default AddUserPreferences;
```

## Best practices

1. **Always provide a `down` migration.** Even if it just reverses `createTable` with `dropTable`. It pays off the first time a migration needs to be rolled back.
2. **Prefer `bulkSeed` over multiple `seed` calls.** Rows with the same columns go in one INSERT instead of N.
3. **Test migrations on every target database.** If your app supports MySQL and Postgres, run both sets of migrations in CI.
4. **Keep migrations small and focused.** One logical change per migration file.
5. **Never edit an already-applied migration.** Create a new migration that corrects or rolls back the earlier one.

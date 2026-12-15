# MasterRecord Migrations Guide

Complete guide for database migrations and seed data with MySQL, SQLite, and PostgreSQL.

> **ESM only.** MasterRecord v1.0+ is a pure ESM package. Every example below uses `import`/`export default` syntax. Your host project must have `"type": "module"` in its `package.json`.

## Table of Contents
- [Overview](#overview)
- [Quick Start](#quick-start)
- [Database Support](#database-support)
- [Creating Migrations](#creating-migrations)
  - [Indexes](#indexes)
  - [Partial / filtered indexes](#partial--filtered-indexes-where)
- [Reliability & observability](#reliability--observability)
- [Seed Data](#seed-data)
- [Migration Commands](#migration-commands)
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

Migration files are classes that extend `masterrecord.schema`. They must implement `async up(table)` and `async down(table)` methods. Always call `await this.init(table)` first inside each method.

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
        });
    }

    async down(table) {
        await this.init(table);
        await this.dropColumn({ tableName: 'User', name: 'phone_number' });
    }
}

export default AddPhoneToUser;
```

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

### Making a column optional in place: `dropNotNull`

`alterColumn` restates the whole column (on PostgreSQL it also sets the type, and on SQLite it rebuilds the table from the
model). To only relax NOT NULL — for example on a legacy column the model no longer declares — use `dropNotNull`:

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
| `{ column, isNull: true \| false }` | `NEW.column IS [NOT] NULL` |
| `{ exists: { tableName, match: { theirColumn: 'newRowColumn' } } }` | a row of `tableName` matches on every pair; `notExists` for none |
| `{ all: [...] }` / `{ any: [...] }` / `{ not: cond }` | AND / OR / NOT |

`on` is `['insert', 'update']` by default; add `'delete'` to refuse deletes (1.43.0). In a delete the condition reads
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
- `columns` (string[], required) — columns to index
- `indexName` (string, optional) — overrides the generated name (`idx_<table>_fts`)
- `config` (string, optional) — Postgres-only `to_tsvector` config (defaults to `'english'`)

**Rows that were there before the index (1.43.0).** On SQLite the FTS5 index made on a table that already holds rows
finds only rows written afterwards. `rebuildFullTextIndex` indexes what the table holds, idempotently:

```javascript
await this.createFullTextIndex({ tableName: 'Document', columns: ['title', 'content'] });
await this.rebuildFullTextIndex({ tableName: 'Document', columns: ['title', 'content'] });
```

SQLite runs FTS5 `'rebuild'`; PostgreSQL recomputes the tsvector column from `columns` (required there) and `config`,
as creation does; MySQL needs nothing (a FULLTEXT index covers existing rows) and does nothing.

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

#### Partial / filtered indexes (`where`)

Add a `where` predicate to index/enforce uniqueness over only the matching rows — e.g. **one default per scope**, or unique email among non-deleted rows:

```javascript
// at most one is_default = 1 per scope_id (DB-enforced)
await this.createCompositeIndex({
    tableName: 'Setting',
    columns: ['scope_id'],
    indexName: 'one_default_per_scope',
    unique: true,
    where: 'is_default = 1',          // raw SQL predicate (not user input)
});

// unique email only among rows that aren't soft-deleted
await this.createIndex({
    tableName: 'User', columnName: 'email', indexName: 'uniq_active_email',
    unique: true, where: 'deleted_at IS NULL',
});
```

| Engine | `where` support |
| --- | --- |
| PostgreSQL | native partial index |
| SQLite | native partial index (3.8+) |
| MySQL | **not supported** — masterrecord throws at migration time (MySQL has no partial indexes). Enforce the invariant in the write path or via a generated column. |

You can also declare these on the entity/context (`this.compositeIndex(Model, ['scope_id'], { unique: true, where: 'is_default = 1' })`) and `add-migration` will generate the call for you.

### Removing a migration (EF `migrations remove`)

```bash
masterrecord remove-migration AppContext          # deletes the latest migration file (must be pending)
masterrecord remove-migration AppContext --force  # applied? revert it (down, transactional) first, then delete
```

Like Entity Framework, a migration that has already been applied to the database is refused unless `--force`, which runs its `down()` in its own transaction (via the same atomic step as `update-database`), removes its tracking row, updates the snapshot's `latestMigration`, and then deletes the file.

## Reliability & observability

Migrations are designed to fail loudly and be observable — there are no silent no-ops:

- **Generated migrations are self-contained.** `add-migration` bakes the full column spec into each `addColumn`/`dropColumn` (`await this.addColumn({ tableName, name, type, … })`), so a migration replays deterministically on every database regardless of how far the committed snapshot has advanced.
- **Idempotent column ops.** `addColumn` skips if the column already exists (symmetric with `dropColumn`'s skip-if-gone and `createTable`'s `IF NOT EXISTS`), so re-running a migration — or applying one to a database that already has part of the schema — is safe. The existence check uses live introspection, which throws on a real error, so a genuine failure still aborts loudly.
- **Loud failures.** `addColumn`/`dropColumn`/`alterColumn`/`dropNotNull` and the index operations throw on an incomplete operand or a context with no database; introspection (`tableExists`/`getTableInfo`) throws on a real error instead of masquerading as “table absent”; MySQL throws on partial-index `where`. A failed step aborts the migration rather than marking it applied.
- **Observable DDL.** Every statement run by a migration is logged as `[masterrecord:migration] …`, **including in production**. Set `MR_SILENT_MIGRATIONS=true` to suppress it.

## Seed Data

### Single-row seeding

```javascript
import masterrecord from 'masterrecord';

class SeedRoles extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.createTable(table.Role);

        this.seed('Role', { name: 'Admin', description: 'Administrator role' });
        this.seed('Role', { name: 'User', description: 'Regular user role' });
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

        this.bulkSeed('User', [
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

Seeds are idempotent — re-running a migration won't create duplicate rows, because MasterRecord emits the database-native "insert or ignore" form (`INSERT OR IGNORE`, `INSERT IGNORE`, or `ON CONFLICT DO NOTHING`). This requires a unique constraint or primary key on the target table.

### Conditional seeding by database

```javascript
import masterrecord from 'masterrecord';

class SeedSettings extends masterrecord.schema {
    async up(table) {
        await this.init(table);
        await this.createTable(table.Setting);

        if (this.context.isPostgres) {
            this.seed('Setting', { key: 'postgres_feature', value: 'enabled' });
        }
        if (this.context.isMySQL) {
            this.seed('Setting', { key: 'mysql_feature', value: 'enabled' });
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

# Operate on every context in the project at once
masterrecord enable-migrations-all
masterrecord add-migration-all <MigrationName>
masterrecord update-database-all

# Inspect without changing anything
masterrecord migrations-status <ContextName>     # applied (with timestamps) vs pending
masterrecord script <ContextName> [-o file.sql]  # SQL for pending migrations, NOT applied (DBA review)

# Override the connection for one run (JSON, optionally keyed by context name)
masterrecord update-database <ContextName> --connection '{"type":"sqlite","connection":"./tmp/"}'
```

Each migration is applied **atomically** (its DDL and its tracking-table row commit or roll back together) on SQLite and PostgreSQL; MySQL DDL implicitly commits, so a failed MySQL migration may leave earlier statements of that migration applied — re-run after fixing. A generated migration for a removed+added column with the same definition carries a `// POSSIBLE RENAME` advisory with the `renameColumn(...)` call to use instead of the data-destroying drop+add (like EF, renames are never guessed).

`update-database` applies **every pending migration** in timestamp order (not
just the latest file) and records each after it succeeds, so re-running it is a
no-op. `update-database-all` does the same for **every context in the project**:
it applies all pending migrations per context, records each, isolates each
context's database connection, prints a per-context summary of what was applied,
and **exits non-zero if any context fails** — so a deploy or CI step detects a
partial failure instead of it passing silently.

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
> migration's `up()` (e.g. `await this._execute("UPDATE ...")`) and test the run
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

        this.bulkSeed('Category', [
            { name: 'Electronics', slug: 'electronics' },
            { name: 'Clothing', slug: 'clothing' },
            { name: 'Books', slug: 'books' },
        ]);

        this.seed('User', {
            name: 'Admin',
            email: 'admin@shop.com',
            role: 'admin',
        });

        this.bulkSeed('Product', [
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

        // Works across all databases
        await this.addColumn({
            tableName: 'User',
            name: 'preferences',
            type: 'text',
        });

        // PostgreSQL: upgrade to native JSONB
        if (this.context.isPostgres) {
            await this.alterColumn({
                tableName: 'User',
                table: { name: 'preferences', type: 'jsonb' },
            });
        }

        this.seed('User', {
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
2. **Prefer `bulkSeed` over multiple `seed` calls.** It's one INSERT instead of N.
3. **Test migrations on every target database.** If your app supports MySQL and Postgres, run both sets of migrations in CI.
4. **Keep migrations small and focused.** One logical change per migration file.
5. **Never edit an already-applied migration.** Create a new migration that corrects or rolls back the earlier one.

# Full-Text Search

MasterRecord ships a portable full-text search API that runs on top of each engine's native FTS implementation:

| Engine     | Implementation                                                  |
| ---------- | --------------------------------------------------------------- |
| SQLite     | FTS5 external-content virtual table + AFTER INSERT/UPDATE/DELETE triggers |
| PostgreSQL | `tsvector` column + GIN index + maintenance trigger             |
| MySQL      | `FULLTEXT INDEX`                                                |

Your migration and query code stays the same across all three. What differs is the rank algorithm (BM25, `ts_rank`, MySQL relevance) and what the query text may contain: see [Engine-specific query syntax](#engine-specific-query-syntax). With [`prefix: true`](#search-as-you-type) the query text means the same on every engine.

---

## Why not just use `.like()`?

`LIKE` does a literal substring match without ranking or splitting into words. `.search()` finds whole words. For "the user typed a few words, show the best matches first" you want FTS. Here's the practical difference:

| Need                                                | `.like()`   | `.search()` |
| --------------------------------------------------- | ----------- | ----------- |
| Find rows containing this exact substring           | ✅          | ❌          |
| Find words that begin with `auth`                   | only at the start of the column (`auth%`) | ✅ with `prefix: true` |
| Match `auth login` regardless of word order         | ❌          | ✅          |
| Rank results by relevance                           | ❌          | ✅          |
| Fast on large tables                                | ❌ (scan)   | ✅ (index)  |

If you want simple substring filtering, stay with `.like()`. If you want a search box, use `.search()`.

---

## Setup — in a migration

Declare the index alongside `createTable`:

```js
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

### `createFullTextIndex(info)`

| Option       | Type     | Required | Description                                                                                |
| ------------ | -------- | -------- | ------------------------------------------------------------------------------------------ |
| `tableName`  | string   | yes      | Source table.                                                                              |
| `columns`    | string[] | yes      | Columns to index, in order.                                                                |
| `indexName`  | string   | no       | Override the generated index name (`idx_<table>_fts` by default). SQLite ignores it.       |
| `config`     | string   | no       | Postgres-only `to_tsvector` config (defaults to `'english'`). Ignored on SQLite and MySQL. |

Per-engine effect:

- **SQLite** — creates `<TableName>_fts` virtual table with `content=<TableName>, content_rowid=id`, plus AFTER INSERT/UPDATE/DELETE sync triggers. It follows every later write; rows that are in the table already need `rebuildFullTextIndex()`. The table needs an integer primary key named `id`.
- **Postgres** — adds a `__tsv tsvector` column, backfills it from existing rows, creates a GIN index, and installs a BEFORE INSERT/UPDATE trigger that keeps `__tsv` in sync with the listed columns.
- **MySQL** — `ALTER TABLE … ADD FULLTEXT INDEX (col1, col2)`. MySQL maintains the index automatically; no triggers needed.

To index other columns, drop the index and create it again.

On PostgreSQL, put the columns that you search on their own among the first three of `columns`: see [Searching some of the columns](#searching-some-of-the-columns).

### `rebuildFullTextIndex(info)`

Indexes the rows that are in the table already. Call it after `createFullTextIndex` on a table that has rows, with the same `tableName`, `columns` and `config`:

```js
await this.createFullTextIndex({ tableName: 'MemoryDoc', columns: ['title', 'body'] });
await this.rebuildFullTextIndex({ tableName: 'MemoryDoc', columns: ['title', 'body'] });
```

SQLite needs it. PostgreSQL and MySQL index existing rows when the index is created, so there it changes nothing on a new index. See also the [Migrations Guide](MIGRATIONS_GUIDE.md#full-text-search-indexes).

**A PostgreSQL index made before 1.56.0** keeps working and finds the same rows. A search in only some of its columns is slow, though, when many rows match: the words of the index do not say yet which column they are from, so the text of each row found is read. Rebuild it once in a migration to change that. It writes every row of the table. Without `config` the index keeps the one it has (1.56.0).

### `dropFullTextIndex(info)`

| Option      | Type   | Required | Description                                  |
| ----------- | ------ | -------- | -------------------------------------------- |
| `tableName` | string | yes      | Source table.                                |
| `indexName` | string | no       | MySQL: the custom name you set on create.    |

Reverses everything `createFullTextIndex` did. On SQLite and PostgreSQL it may run when the index is already gone; on MySQL that is an error.

---

## Querying — at runtime

```js
const docs = await ctx.MemoryDoc
    .search({ in: ['title', 'body'], query: 'auth login' })
    .toList();

// Each row exposes a __rank field
for (const d of docs) {
    console.log(d.__rank, d.title);
}
```

### `.search(opts)`

| Option  | Type     | Required | Description                                                             |
| ------- | -------- | -------- | ----------------------------------------------------------------------- |
| `in`    | string[] | yes      | Columns to search: all columns of the index or some of them. See [Searching some of the columns](#searching-some-of-the-columns). |
| `query` | string   | yes      | Search terms, not empty. Engine-specific syntax (see below), or plain words with `prefix`. |
| `prefix` | boolean | no       | Match words by how they begin, for a search box (1.52.0). See [Search as you type](#search-as-you-type). |
| `config` | string  | no       | PostgreSQL: the text-search config the index was made with. Default: the database's own, or `'simple'` with `prefix` (1.52.0). Pass it when the index has another one. |

Returns a chainable query builder, just like `.where()`. Each returned row gets a `__rank` field; the best match comes first.

### Composition

`.search()` composes with `.where()`, `.take()`, `.skip()`, `.orderBy()`. The search predicate ANDs with `.where()` conditions:

```js
// Workspace-scoped FTS, the third page of 10
const page = await ctx.MemoryDoc
    .search({ in: ['title', 'body'], query: 'auth login' })
    .where(d => d.workspace_id == ctx.$$, workspaceId)
    .take(10)
    .skip(20)
    .toList();
```

The search is part of the query everywhere: `.count()`, `.exists()`, `.sum()` and the other aggregates, `.groupBy()`,
`.join()`, `.executeUpdate()`, `.executeDelete()` and as a subquery.

If you chain your own `.orderBy()`, it replaces the default rank ordering:

```js
// Most-recently-updated first, regardless of rank
const docs = await ctx.MemoryDoc
    .search({ in: ['title', 'body'], query: 'auth' })
    .orderByDescending(d => d.updated_at)
    .toList();
```

### Searching some of the columns

With an index on `['title', 'name', 'body']`, `in: ['title', 'name']` finds rows by the words of these two columns only, and only these words count for the rank. With more than one word, one may be in the title and another in the name. The order of the names does not matter.

```js
const docs = await ctx.MemoryDoc.search({ in: ['title', 'name'], query: typed, prefix: true }).toList();
```

Before 1.56.0, SQLite and PostgreSQL looked in every column of the index, whatever `in` named.

| Engine | What it needs |
| ------ | ------------- |
| SQLite | Nothing: one index serves every choice of its columns |
| PostgreSQL | Nothing. It is quickest with the first three columns of the index. For the others, and with an index [made before 1.56.0](#rebuildfulltextindexinfo), the text of the rows found is read as well |
| MySQL | A `FULLTEXT` index on exactly these columns, for each choice of columns that you search |

So on MySQL, add an index of its own for each choice, with a name of its own:

```js
await this.createFullTextIndex({ tableName: 'MemoryDoc', columns: ['title', 'name', 'body'] });
if (this.context.isMySQL) {
    await this.createFullTextIndex({ tableName: 'MemoryDoc', columns: ['title', 'name'], indexName: 'idx_memorydoc_fts_title_name' });
}
```

Only on MySQL: on SQLite and PostgreSQL a table has one full-text index, and the second call would change it. In `down()`, drop the second one by its `indexName`, also only on MySQL.

A column that the search cannot use is an error that names it: one that the model does not have when `.search()` is called, and one that is not in the index (on MySQL, no index on exactly this list) when the query runs.

---

## Engine-specific query syntax

Without `prefix`, the `query` string goes to the engine's native FTS operator, so syntax differs:

| Engine     | Operator                                        | What the text may contain                            |
| ---------- | ----------------------------------------------- | ---------------------------------------------------- |
| SQLite     | `MATCH 'terms'`                                 | Words (all must match), `auth*` (prefix), `auth OR login`, `NEAR(auth login, 5)`, `"exact phrase"` |
| PostgreSQL | `@@ plainto_tsquery('terms')`                   | Words (all must match). There are no operators |
| MySQL      | `MATCH(...) AGAINST(? IN NATURAL LANGUAGE MODE)` | Words (a row with any of them matches). There are no operators |

With the `'english'` config, PostgreSQL also finds other forms of a word (`run` finds "running") and does not index common words such as "the" and "before".

On SQLite, signs in the text can be an error: `what's` and `auth & login` throw "syntax error", `auth-login` throws "'login' is not a column of the full-text index". Operators stay inside the columns of `in`. Use [`prefix: true`](#search-as-you-type) for text that people type.

> **The ranking *score* and exact ordering will differ across engines** — BM25 is not the same as `ts_rank` is not the same as MySQL relevance. Rows with the same score have no fixed order.

If your app's correctness depends on matching specific tokens or operator semantics, pick an engine and stay on it.

---

## Reading rank

Every row returned from a `.search()` query has a `__rank` field added:

```js
const rows = await ctx.MemoryDoc
    .search({ in: ['title', 'body'], query: 'auth' })
    .toList();
console.log(rows[0].__rank); // numeric
```

The scale differs per engine — Postgres and MySQL return positive values where higher means more relevant; SQLite's BM25 returns negative values where lower (more negative) means more relevant. **You should not compare rank values across engines.** Within a single query they're consistent for sorting.

---

## Patterns

### Search as you type

`prefix: true` works the same on every engine: each word is found by how it begins, and every word must be there.

```js
// migration: words are kept as they are written
await this.createFullTextIndex({ tableName: 'MemoryDoc', columns: ['title', 'body'], config: 'simple' });

// 'sec rev' finds "Security review"
const docs = await ctx.MemoryDoc.search({ in: ['title', 'body'], query: typed, prefix: true }).take(10).toList();
```

- What somebody types is only words. Signs and operators are left out, so nothing typed can be an error; a query with no
  letter or digit finds nothing.
- **On PostgreSQL the index needs `config: 'simple'`.** The default config stores "security" as "secur", so "secu" and
  "secur" would be found and "securi" would not. SQLite and MySQL do not shorten words.
- MySQL does not index its stop words ("the", "and") nor words shorter than `innodb_ft_min_token_size` (3), so typing one
  whole finds nothing there.

### Scoped search

Combine `.search()` with `.where()` on a tenant column:

```js
const docs = await ctx.MemoryDoc
    .search({ in: ['title', 'body'], query })
    .where(d => d.workspace_id == ctx.$$, workspaceId)
    .toList();
```

### Pagination

`.search()` + `.skip().take()` work together. Rows with the same rank have no fixed order, so one of them can come on two pages. Order by a unique column when that matters: `.orderBy(d => d.id)` replaces the order by rank.

### Returning rank to the UI

You can read `__rank` on the row, but `JSON.stringify(row)`, `toObject()` and `toObjectList()` leave it out, and `pick()` cannot name it. Copy it:

```js
const results = await ctx.MemoryDoc.search({ in: ['title', 'body'], query }).toList();
return results.map(d => ({ id: d.id, title: d.title, score: d.__rank }));
```

---

## Caveats

- **MySQL needs a `FULLTEXT` index on exactly the columns of `in`.** With an index on `[title, body]`, `in: ['title']` is an error there and works on SQLite and PostgreSQL. See [Searching some of the columns](#searching-some-of-the-columns).
- **MySQL FULLTEXT requires InnoDB ≥ 5.6** (or MyISAM). Older versions need a different table engine.
- **Postgres requires a `to_tsvector`-compatible config.** Default is `'english'`. Pass `config: 'simple'` for no stemming, or any other Postgres config you've configured. Give `.search()` the same `config` when it is not the database's own default.
- **Existing rows on SQLite.** Rows that were in the table before `createFullTextIndex` are found only after [`rebuildFullTextIndex()`](#rebuildfulltextindexinfo).

---

## When NOT to use this

Both runtime search and the schema setup add complexity. Skip them if:

- You only need substring matching → use `.like()`.
- Your dataset is tiny and a full table scan is fine.
- You need cross-language or fuzzy matching beyond what BM25/`ts_rank` provide — reach for a dedicated search engine (Meilisearch, Elastic, Typesense) and integrate it as a separate service.

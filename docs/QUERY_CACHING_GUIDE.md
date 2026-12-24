# Query Caching Guide

MasterRecord can keep the result of a query in memory and answer the same query from there:
- **Opt-in** with `.cache()`
- **Short-lived**: 5 seconds by default, and cleared by `endRequest()`
- **Automatic invalidation** when this process changes the table

There is **one cache for the process**, shared by every context. Read [Limits](#limits) before you use it for data that other processes or raw SQL change.

---

## Quick Start

### 1. Express Middleware (Recommended)

```javascript
import express from 'express';
import AppContext from './models/AppContext.js';

const app = express();

// Middleware: one context per request
app.use((req, res, next) => {
    req.db = new AppContext();

    // When the request ends: clear the cache, give the connection back
    res.on('close', () => {
        req.db.endRequest();
        req.db.close();
    });

    next();
});

// Routes
app.get('/api/categories', async (req, res) => {
    // Opt-in caching with .cache()
    const categories = await req.db.Categories.cache().toList();
    res.json(categories);
});

app.get('/api/users/:id', async (req, res) => {
    // No .cache() = always fresh (default)
    const user = await req.db.User.findById(req.params.id);
    res.json(user);
});

app.listen(3000);
```

---

## How It Works

### Default Behavior (No Caching)

```javascript
// Without .cache() - always hits database
const user1 = await db.User.findById(1);  // DB query
const user2 = await db.User.findById(1);  // DB query again (no cache)
```

### Opt-In Caching

```javascript
// With .cache() - caches result
const categories1 = await db.Categories.cache().toList();  // DB query, cached
const categories2 = await db.Categories.cache().toList();  // Cache hit!
```

`.cache()` may stand anywhere in the query. It works for `toList()`, `first()`, `single()`, `findById()`, `exists()` and `pluck()`. `count()`, `sum()`, the other aggregates and `groupBy()` always ask the database, and `pick()` after `cache()` throws. A result without rows is not cached.

### Read-Only Results

Every caller of a cached query gets the same row objects. Do not change them: other callers would see the change, and `saveChanges()` on another context would not save it. Read the row again without `.cache()` to edit it.

### Shared by the Process

```javascript
// Request 1
app.get('/route1', async (req, res) => {
    const cats = await req.db.Categories.cache().toList();  // DB query
    res.json(cats);
});

// Request 2
app.get('/route2', async (req, res) => {
    // DB query, or a cache hit when request 1 is still running
    const cats = await req.db.Categories.cache().toList();
    res.json(cats);
});
```

`endRequest()` clears the whole cache, also for the other requests that are running. `close()` does not clear it. Without `endRequest()`, a result lives until its time (TTL) is over.

---

## When to Use `.cache()`

### ✅ DO use .cache() for:

```javascript
// Reference data (rarely changes)
const categories = await db.Categories.cache().toList();
const countries = await db.Countries.cache().toList();
const settings = await db.Settings.cache().toList();

// Lookup tables
const roles = await db.Roles.cache().toList();
const permissions = await db.Permissions.cache().toList();
```

### ❌ DON'T use .cache() for:

```javascript
// Rows you want to edit, and user-specific data
const user = await db.User.findById(userId);  // No .cache()

// Real-time data
const liveOrders = await db.Orders
    .where(o => o.status == $$, 'pending')
    .toList();  // No .cache()

// Financial/sensitive data
const transactions = await db.Transactions
    .where(t => t.user_id == $$, userId)
    .toList();  // No .cache()
```

---

## Complete Examples

### Example 1: E-Commerce API

```javascript
// With the middleware from Quick Start

// Categories - cache (rarely changes)
app.get('/api/categories', async (req, res) => {
    const categories = await req.db.Categories
        .cache()
        .toList();
    res.json(categories);
});

// Products - cache
app.get('/api/products', async (req, res) => {
    const products = await req.db.Products
        .where(p => p.active == $$, true)
        .cache()
        .toList();
    res.json(products);
});

// User profile - NO cache (user-specific)
app.get('/api/profile', async (req, res) => {
    const user = await req.db.User.findById(req.user.id);  // No .cache()
    res.json(user);
});

// Cart - NO cache (real-time)
app.get('/api/cart', async (req, res) => {
    const cart = await req.db.Cart
        .where(c => c.user_id == $$, req.user.id)
        .toList();  // No .cache()
    res.json(cart);
});
```

### Example 2: Admin Dashboard

```javascript
app.get('/admin/dashboard', async (req, res) => {
    const db = req.db;

    const stats = {
        // Counts always ask the database
        totalUsers: await db.User.count(),
        totalOrders: await db.Orders.count(),

        // Cache reference data
        categories: await db.Categories.cache().toList(),

        // No cache for real-time data
        recentOrders: await db.Orders
            .orderByDescending(o => o.created_at)
            .take(10)
            .toList()  // No .cache() - always fresh
    };

    res.render('dashboard', stats);
});
```

### Example 3: Background Job

```javascript
// Cron job - process orders
cron.schedule('*/5 * * * *', async () => {
    const db = new AppContext();
    try {
        // Get pending orders (no cache - real-time)
        const orders = await db.Orders
            .where(o => o.status == $$, 'pending')
            .toList();  // No .cache()

        for (const order of orders) {
            await processOrder(order);
            order.status = 'processed';
        }

        await db.saveChanges();  // Drops cached results of Orders
    } finally {
        await db.close();
    }
});
```

---

## Cache Invalidation

Changing a table through MasterRecord drops the cached results of that table, for every context in the process:

```javascript
app.post('/api/categories', async (req, res) => {
    const db = req.db;

    // Cache categories
    const cats = await db.Categories.cache().toList();  // DB query, cached

    // Add new category
    const newCat = db.Categories.new();
    newCat.name = req.body.name;
    await db.saveChanges();  // Drops the cached results of Categories

    // Next query hits database (fresh)
    const freshCats = await db.Categories.cache().toList();  // DB query

    res.json(newCat);
});
```

`saveChanges()`, `insert()`, `upsert()`, `executeUpdate()`, `executeDelete()` and the bulk methods all do this.

### Limits

In these cases a cached result stays old until its TTL is over or `endRequest()` runs:

- Another process changed the table. Several processes can share one cache through Redis: see [Redis-Based Distributed Caching](../readme.md#redis-based-distributed-caching-production) in the readme
- Raw SQL changed it: `db.execute('UPDATE …')`. Call `db.clearQueryCache()` after it
- A related table changed. `db.Categories.include(c => c.Products).cache()` is dropped when `Categories` changes, not when `Products` changes. The same goes for a table used only in a subquery

Since 1.58.0, rows that were read before a change and arrive after it are not kept: the next query reads them again.

Since 1.55.0:

- Inside a transaction, `.cache()` reads from the database and keeps nothing, so a rollback leaves no wrong rows behind
- Contexts for several databases or PostgreSQL schemas each have their own entries, also when their tables have the same names

---

## Comparison with Active Record

### Active Record (Rails)

```ruby
# Rails controller
class CategoriesController < ApplicationController
  def index
    # Query cache automatically enabled for request
    @categories = Category.where(active: true).to_a
    # Cache automatically cleared after request
  end
end
```

### MasterRecord (Node.js)

```javascript
// Express route
app.get('/categories', async (req, res) => {
    // Opt-in caching with .cache()
    const categories = await req.db.Categories
        .where(c => c.active == $$, true)
        .cache()  // Explicitly opt-in
        .toList();
    res.json(categories);
    // Cache cleared by middleware
});
```

**Key differences:**
- Active Record: Cache **enabled by default** for all queries of a request
- MasterRecord: Cache **opt-in** with `.cache()`
- Active Record: Each request has its own cache
- MasterRecord: One cache for the process, cleared by `endRequest()` and by the TTL

---

## Configuration

### Environment Variables

```bash
QUERY_CACHE_TTL=5000               # Milliseconds a result is kept (default 5000)
QUERY_CACHE_SIZE=1000              # Cached queries; the least recently used is dropped (default 1000)
QUERY_CACHE_ENABLED=true           # "false" turns .cache() off (default true)
```

They are read once, when the first context is created. MasterRecord does not read an `.env` file by itself: start your app with `node --env-file=.env app.js`, or set them before the first `new AppContext()`.

The TTL is the same for every query. `db.setQueryCacheEnabled(false)` turns the cache off while the process runs, for all contexts.

---

## Testing

### Unit Tests

```javascript
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import AppContext from '../models/AppContext.js';

describe('Category API', () => {
    let db;

    beforeEach(() => {
        db = new AppContext();
        db.clearQueryCache();
    });

    afterEach(async () => {
        await db.close();
    });

    it('caches category queries', async () => {
        const before = db.getCacheStats().hits;
        await db.Categories.cache().toList();
        await db.Categories.cache().toList();

        assert.equal(db.getCacheStats().hits, before + 1);  // Second query hit cache
    });

    it('does not cache without .cache()', async () => {
        await db.Categories.toList();
        await db.Categories.toList();

        assert.equal(db.getCacheStats().size, 0);  // Nothing cached
    });
});
```

The first test needs at least one category in the table, because a result without rows is not cached.

---

## Best Practices

### ✅ DO:
- Cache reference data (categories, settings, countries)
- Call `db.endRequest()` and `db.close()` at the end of a request
- Treat cached rows as read-only
- Monitor cache stats in development

### ❌ DON'T:
- Cache user-specific data
- Cache real-time data
- Cache financial/sensitive data
- Use `.cache()` on frequently updated tables
- Use `.cache()` inside a transaction

---

## Troubleshooting

### Stale data

```javascript
// How long can a result live? Unset means 5000 (5 seconds)
console.log(process.env.QUERY_CACHE_TTL);

// Clear the cache now
db.clearQueryCache();
```

Then compare the case with the [Limits](#limits) above. Is `endRequest()` called when a request ends?

### Low cache hit rate

```javascript
console.log(db.getCacheStats());
// { size: 1, maxSize: 1000, hits: 1, misses: 1, hitRate: '50.00%', enabled: true }
```

Only queries with `.cache()` count. When `hits` and `misses` are both 0, no query used `.cache()`. Many misses and few hits mean that the query or its values differ each time, that the table changes often, or that the cache is cleared before the second read.

---

## Summary

1. **Opt-in** with `.cache()`, for reference data that you only read
2. **One cache per process**: 5 seconds by default, cleared by `endRequest()`
3. **Automatic invalidation** when this process changes the table through MasterRecord

```javascript
// Setup (once)
app.use((req, res, next) => {
    req.db = new AppContext();
    res.on('close', () => { req.db.endRequest(); req.db.close(); });
    next();
});

// Use (in routes)
const categories = await req.db.Categories.cache().toList();  // Cached
const user = await req.db.User.findById(id);  // Not cached (default)
```

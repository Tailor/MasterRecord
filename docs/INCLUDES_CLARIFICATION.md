# .includes() Syntax Clarification

This guide is about `.includes()` in a condition, which becomes SQL `IN (…)`. Loading related rows with `include()` is something else: see [Loading related rows](../readme.md#loading-related-rows).

## Common Confusion: Two Different `.includes()` Methods

There are **two different** `.includes()` methods that developers confuse:

### 1. JavaScript's Native `.includes()` ❌ NOT SUPPORTED
```javascript
// ❌ WRONG - This is JavaScript's array.includes()
const ids = [1, 2, 3];
await context.User.where(u => ids.includes(u.id)).toList();
//                            ^^^ JavaScript variable reference
```

**Why it doesn't work:**
- The lambda `u => ...` is read as **text**, not executed as JavaScript
- The text contains the name `ids`, not the array, and MasterRecord cannot look up the variable

**Error:**
```
masterrecord: cannot read the condition 'ids.func' in 'u => ids.func'. It must name a column of 'u'.
```

---

### 2. MasterRecord's `.includes()` ✅ SUPPORTED
```javascript
// ✅ CORRECT - This is MasterRecord's special syntax
const ids = [1, 2, 3];
await context.User.where(u => $$.includes(u.id), ids).toList();
//                            ^^ MasterRecord placeholder
//                                               ^^^ Pass array as argument
```

**Why it works:**
- `$$` is a **placeholder** that MasterRecord recognizes
- The array `ids` is passed as a **separate argument**
- MasterRecord reads `$$.includes(u.id)` as `u.id.any($$)`

**Generated SQL** (SQLite; the other engines quote names in their own way, and PostgreSQL writes `$1, $2, $3`):
```sql
SELECT u.id, u.name, u.age, u.role_id FROM [User] AS u WHERE u.id IN (?, ?, ?)
-- Parameters: [1, 2, 3]
```

An empty array matches no row.

---

## Side-by-Side Comparison

| Feature | JavaScript `.includes()` | MasterRecord `.includes()` |
|---------|-------------------------|---------------------------|
| Syntax | `array.includes(field)` | `$$.includes(field)` |
| Where used | JavaScript code | MasterRecord lambdas |
| Array location | Inside lambda | Separate argument |
| Supported in a lambda | ❌ No | ✅ Yes |

---

## Examples: Wrong vs Right

### ❌ Wrong: JavaScript Syntax
```javascript
const userIds = [1, 2, 3];
const roleIds = [10, 20];

// ❌ Throws "cannot read the condition"
await context.User
    .where(u => userIds.includes(u.id) && roleIds.includes(u.role_id))
    .toList();
```

### ✅ Right: MasterRecord Syntax
```javascript
const userIds = [1, 2, 3];
const roleIds = [10, 20];

// ✅ Correct
await context.User
    .where(u => $$.includes(u.id), userIds)
    .and(u => $$.includes(u.role_id), roleIds)
    .toList();

// The same in one condition: one value for each $$, from left to right
await context.User
    .where(u => $$.includes(u.id) && $$.includes(u.role_id), userIds, roleIds)
    .toList();

// Generates: WHERE u.id IN (?, ?, ?) AND u.role_id IN (?, ?)
// Params: [1, 2, 3, 10, 20]
```

### NOT IN
```javascript
await context.User.where(u => !$$.includes(u.id), [1, 2, 3]).toList();
// Generates: WHERE u.id NOT IN (?, ?, ?)
```

With an empty array, `!$$.includes(…)` matches every row.

---

## Alternative Syntax: `.any()`

You can also use `.any()` directly (it's what `.includes()` transforms to):

```javascript
// Option 1: .includes()
await context.User.where(u => $$.includes(u.id), [1, 2, 3]).toList();

// Option 2: .any()
await context.User.where(u => u.id.any($$), [1, 2, 3]).toList();

// Option 3: a comma string instead of an array
await context.User.where(u => u.id.any($$), "1,2,3").toList();

// All three generate the same SQL:
// WHERE u.id IN (?, ?, ?)
// Params: [1, 2, 3], or ["1", "2", "3"] for the comma string
```

Another query can stand in place of the array. Then the database compares the lists, and nothing is loaded:

```javascript
const adults = context.User.where(u => u.age >= $$, 18).select(u => u.id);
await context.Post.where(p => $$.includes(p.user_id), adults).toList();
// WHERE p.user_id IN (SELECT …)
```

---

## Why The Lambda is Text

MasterRecord's lambda expressions are **not executed as JavaScript**. They are:

1. **Converted to text**: `r => r.id == $$` becomes the string `"r => r.id == $$"`. You can also pass that string yourself
2. **Parsed**: MasterRecord extracts the row name (`r`), column (`id`), operator (`==`) and placeholder (`$$`)
3. **Converted to SQL**: Generates `WHERE r.id = ?`

**This means:**
- ✅ Can use: MasterRecord syntax (`$$`, `$`, `.any()`, `.includes()`, `.like()`), literals (`'active'`, `18`, `null`), other columns of the row (`u.age > u.role_id`)
- ❌ Cannot use: JavaScript variables, JavaScript methods

---

## Common Mistakes and Solutions

### Mistake 1: Referencing JavaScript Variables
```javascript
const minAge = 18;

// ❌ Wrong
await context.User.where(u => u.age > minAge).toList();
// The age is compared with the text 'minAge': wrong rows on SQLite, an error on PostgreSQL

// ✅ Right
await context.User.where(u => u.age > $$, minAge).toList();
```

A text column is compared without an error on every engine. Take care before `executeUpdate()` and `executeDelete()`: on SQLite, `u.age < minAge` matches every row that has an age.

### Mistake 2: Using JavaScript Array Methods
```javascript
const ids = [1, 2, 3];

// ❌ Wrong: throws "cannot read the condition"
await context.User.where(u => ids.includes(u.id)).toList();

// ✅ Right
await context.User.where(u => $$.includes(u.id), ids).toList();
```

### Mistake 3: Calling JavaScript String Methods
```javascript
// ❌ Wrong: throws "Cannot have inner functions unless its a like, ilike or any call"
await context.User.where(u => u.name.startsWith("John")).toList();

// ✅ Right - Use SQL LIKE
await context.User.where(u => u.name.like($$), "John%").toList();
```

### Mistake 4: Writing true and false in the Lambda
```javascript
// ❌ Wrong: on SQLite this finds no row
await context.User.where(u => u.active == true).toList();

// ✅ Right
await context.User.where(u => u.active == $$, true).toList();
```

---

## Quick Reference

**When writing MasterRecord queries:**

✅ **DO use:**
- `$$` - Placeholder for parameters. `context.$$` is the same, for linters that report `$$` as undefined
- `$` - Single placeholder (backwards compatibility)
- `$$.includes(field)` - IN clause with arrays
- `field.any($$)` - Alternative IN clause syntax
- `field.like($$)` - LIKE clause; `field.ilike($$)` ignores upper and lower case on every engine
- Operators: `==`, `!=`, `>`, `<`, `>=`, `<=`, `&&`, `||`, `!`, parentheses

❌ **DON'T use:**
- JavaScript variables directly (use `$$` placeholders instead)
- JavaScript methods (`array.includes()`, `.startsWith()`, etc.)

---

## Summary

1. Use `$$.includes(field)`, not `array.includes(field)`
2. Pass the array as a separate argument
3. The lambda is read as text, not run as JavaScript

**Correct Pattern:**
```javascript
const values = [1, 2, 3];
await context.Model.where(m => $$.includes(m.field), values).toList();
```

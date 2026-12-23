# Active Record Pattern - entity.save()

A changed row can be saved in two ways:

1. **Entity Framework style** - `await context.saveChanges()`
2. **Active Record style** - `await entity.save()`

Both do the same work: `entity.save()` calls `saveChanges()` of the context the row belongs to.

---

## Active Record Style

### Basic Usage

```javascript
// Load entity
const task = await db.Task.findById(1);

// Modify
task.status = 'completed';
task.completed_at = new Date().toISOString();

// Save
await task.save();
```

### Create New Entity

```javascript
// Create
const task = db.Task.new();
task.name = 'New Task';
task.status = 'pending';

// Save
await task.save();

console.log(task.id);  // Auto-generated ID
```

### Update Multiple Fields

```javascript
const user = await db.User.findById(userId);
user.name = 'Updated Name';
user.email = 'new@example.com';
user.updated_at = new Date().toISOString();

await user.save();  // One UPDATE with the three columns
```

### Delete

```javascript
const task = await db.Task.findById(1);
await task.delete();
```

`delete()` marks the row as deleted and saves, so it also writes every other pending change of the context.

---

## Solving the Detached Entity Problem

A row is *detached* from your point of view when another context loaded it, for example in a service with a context of its own. `saveChanges()` on your context does not write it.

### With attach()

```javascript
const task = await taskService.getTask(taskId);
task.status = 'completed';
db.attach(task);  // Move the row to this context
await db.saveChanges();
```

### With save()

```javascript
const task = await taskService.getTask(taskId);
task.status = 'completed';
await task.save();  // Saves through the context that loaded it
```

**Why this works:**
- The row knows the context that loaded it
- `.save()` calls `saveChanges()` of that context, so no `attach()` is needed

That context must still be open. After its `close()`, `.save()` throws; attach the row to an open context instead. See the [Detached Entities Guide](DETACHED_ENTITIES_GUIDE.md).

---

## Example: Two Services, Two Contexts

### The Problem

```javascript
class AnnotationService {
    async createAnnotation(taskId, data) {
        const task = await this._taskService.getTask(taskId);  // loaded by another context

        const annotation = this._qaContext.Annotation.new();
        annotation.task_id = taskId;
        annotation.data = data;

        task.status = 'completed';  // ❌ Tracked by the other context

        await this._qaContext.saveChanges();  // ❌ Saves the annotation, not the task
    }
}
```

`saveChanges()` prints a warning in this case that names the row it will not save.

### Solution 1: Active Record Style

```javascript
class AnnotationService {
    async createAnnotation(taskId, data) {
        const task = await this._taskService.getTask(taskId);

        const annotation = this._qaContext.Annotation.new();
        annotation.task_id = taskId;
        annotation.data = data;

        task.status = 'completed';

        await annotation.save();  // ✅ Saves annotation
        await task.save();        // ✅ Saves task

        return annotation;
    }
}
```

These are two transactions: when the second `save()` fails, the annotation stays saved.

### Solution 2: Entity Framework Style

```javascript
class AnnotationService {
    async createAnnotation(taskId, data) {
        const task = await this._taskService.getTask(taskId);

        const annotation = this._qaContext.Annotation.new();
        annotation.task_id = taskId;
        annotation.data = data;

        task.status = 'completed';
        this._qaContext.attach(task);  // Move the task to this context

        await this._qaContext.saveChanges();  // Saves both in one transaction
        return annotation;
    }
}
```

### Solution 3: save() inside one transaction

```javascript
class AnnotationService {
    async createAnnotation(taskId, data) {
        return this._qaContext.transaction(async () => {
            const task = await this._taskService.getTask(taskId);
            task.status = 'completed';
            await task.save();

            const annotation = this._qaContext.Annotation.new();
            annotation.task_id = taskId;
            annotation.data = data;
            await annotation.save();

            return annotation;
        });
    }
}
```

A context with the same database settings joins the open transaction, so both rows are saved or neither is. See [Transactions](../readme.md#transactions) in the readme.

---

## Comparison: Both Patterns

### Entity Framework Style

```javascript
// Load entities
const user = await db.User.findById(1);
const task = await db.Task.findById(2);

// Modify both
user.name = 'Updated';
task.status = 'completed';

// Save all at once
await db.saveChanges();
```

**Pros:**
- ✅ One transaction: every change is saved, or none
- ✅ One save call for multiple entities

**Cons:**
- ❌ You need to know which context has which entities

### Active Record Style

```javascript
// Load entities
const user = await db.User.findById(1);
const task = await db.Task.findById(2);

// Modify and save individually
user.name = 'Updated';
await user.save();  // Save user

task.status = 'completed';
await task.save();  // Save task
```

**Pros:**
- ✅ Saves the row wherever it was loaded
- ✅ Familiar to Rails developers

**Cons:**
- ❌ A transaction for each call
- ❌ When a later save fails, the earlier ones stay saved, unless `context.transaction(fn)` is around them

---

## When to Use Each Pattern

### Use `entity.save()` when:

✅ Working with single entities
✅ The entity comes from a service with its own context

```javascript
// Single entity updates
const user = await db.User.findById(userId);
user.last_login = new Date().toISOString();
await user.save();
```

### Use `context.saveChanges()` when:

✅ Several entities change together
✅ All of them must be saved, or none

```javascript
const users = await db.User.where(u => u.active == $$, false).toList();
users.forEach(u => u.deleted_at = new Date().toISOString());
await db.saveChanges();
```

When every row gets the same values, one statement does it without loading the rows. It runs no hooks and writes at once:

```javascript
await db.User.where(u => u.active == $$, false)
    .executeUpdate({ deleted_at: new Date().toISOString() });
```

---

## Complete Examples

### Example 1: User Registration

```javascript
async function registerUser(data) {
    const db = new AppContext();
    try {
        // Create user
        const user = db.User.new();
        user.email = data.email;
        user.name = data.name;
        user.password_hash = await hash(data.password);

        // Save
        await user.save();

        // Send welcome email
        await sendWelcomeEmail(user);

        return user;
    } finally {
        await db.close();
    }
}
```

### Example 2: Task Completion

```javascript
async function completeTask(db, taskId) {
    const task = await db.Task.findById(taskId);
    if (!task) return null;

    task.status = 'completed';
    task.completed_at = new Date().toISOString();
    await task.save();

    // Notify user
    await notifyUser(task.user_id, 'Task completed');

    return task;
}
```

### Example 3: Several Rows (Entity Framework style)

```javascript
async function archiveOldTasks(db) {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    const oldTasks = await db.Task
        .where(t => t.status == $$, 'completed')
        .and(t => t.completed_at < $$, thirtyDaysAgo)
        .toList();

    oldTasks.forEach(task => {
        task.archived = true;
        task.archived_at = new Date().toISOString();
    });

    await db.saveChanges();  // All of them in one transaction

    return oldTasks.length;
}
```

### Example 4: Mixed Pattern

```javascript
async function processOrder(db, orderId, items) {
    // Load order
    const order = await db.Order.findById(orderId);
    order.status = 'processing';
    await order.save();  // Save immediately (Active Record)

    // Create line items
    for (const item of items) {
        const lineItem = db.LineItem.new();  // new() tracks the row
        lineItem.order_id = orderId;
        lineItem.product_id = item.productId;
        lineItem.quantity = item.quantity;
    }

    // Save the line items together (Entity Framework)
    await db.saveChanges();

    return order;
}
```

---

## Rails vs MasterRecord

### Rails (Active Record)

```ruby
# Create
user = User.new
user.name = 'John'
user.save

# Update
user = User.find(1)
user.name = 'Jane'
user.save

# Delete
user.destroy
```

### MasterRecord (Active Record style)

```javascript
// Create
const created = db.User.new();
created.name = 'John';
await created.save();

// Update
const user = await db.User.findById(1);
user.name = 'Jane';
await user.save();

// Delete
await user.delete();
```

---

## Important Notes

### 1. `.save()` saves ALL tracked changes

```javascript
const db = new AppContext();

const user1 = await db.User.findById(1);
user1.name = 'Updated 1';

const user2 = await db.User.findById(2);
user2.name = 'Updated 2';

// Calling save() on either entity saves BOTH
await user1.save();  // Saves user1 AND user2!
```

**Why?** `.save()` calls `context.saveChanges()`, which saves all changed entities of that context in one transaction. When one of them cannot be saved, none is.

**To save only one entity:** save it before you change the next one, or use separate contexts:

```javascript
// Option 1: Save before the next change
const user1 = await db.User.findById(1);
user1.name = 'Updated 1';
await user1.save();  // Only user1 has changes

const user2 = await db.User.findById(2);
user2.name = 'Updated 2';
await user2.save();  // Only user2 has changes
```

```javascript
// Option 2: Separate contexts
const db1 = new AppContext();
const db2 = new AppContext();

const user1 = await db1.User.findById(1);
user1.name = 'Updated 1';
const user2 = await db2.User.findById(2);
user2.name = 'Updated 2';

await user1.save();  // Only saves user1
```

### 2. Which rows have `.save()`

```javascript
// ✅ Rows from new() and from tracked queries
const user = await db.User.findById(1);
await user.save();

// ❌ A plain object, and what insert() returns
const plain = { id: 1, name: 'Test' };
await plain.save();  // TypeError: plain.save is not a function

// ❌ A class instance given to add(): save it with the context
const added = new User();
added.name = 'Test';
db.User.add(added);
await db.saveChanges();
```

A row read with `asNoTracking()` is not tracked: `save()` on it returns `true` and writes nothing. Read the row without `asNoTracking()` when you want to change it.

### 3. Async/await required

```javascript
// ✅ GOOD
await user.save();

// ❌ BAD: Doesn't wait for save, and an error becomes an unhandled rejection
user.save();
```

---

## Summary

```javascript
// Active Record: the row's own context saves
await entity.save();

// Entity Framework: this context saves
await context.saveChanges();
```

- Both write every pending change of one context, in one transaction, and run the same [lifecycle hooks](../readme.md#lifecycle-hooks)
- `entity.save()` needs no `attach()` for a row that another open context loaded
- For several contexts that must succeed or fail together, use `context.transaction(fn)`

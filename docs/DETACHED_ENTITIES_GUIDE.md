# Detached Entity Problem - Solutions

## The Problem

```javascript
// The task service loads the task through its own context
const task = await this._taskService.getTask(taskId);

// This service modifies it
task.status = 'completed';

// Try to save - the task change is NOT written by this context ❌
await this._qaContext.saveChanges();  // Task change not persisted here

// Why? The task is "detached" - it is tracked by a DIFFERENT context
```

**Root Cause:** The task was loaded in a different context (`taskService`) and is tracked there, not by the current context (`_qaContext`). `_qaContext.saveChanges()` only writes entities *it* tracks.

> `saveChanges()` still returns `true` here, but it prints a warning when rows
> of a *different* context instance have unsaved changes: the warning names them
> and lists the fixes (save on the owning context, use `entity.save()`, or
> re-track with `context.attach(entity)`). Unmodified rows cause no warning. If
> your process has several contexts with changes of their own at the same time,
> for example one for each request, set `MASTERRECORD_SILENCE_CROSS_CONTEXT=1`
> to silence it.

---

## How Other ORMs Solve This

### Entity Framework (.NET)
```csharp
// Solution 1: Attach
context.Attach(task);
context.Entry(task).State = EntityState.Modified;
context.SaveChanges();

// Solution 2: Update (simpler)
context.Update(task);
context.SaveChanges();
```

### Hibernate (Java)
```java
// Solution: Merge
session.merge(task);
session.flush();
```

### Active Record (Rails)
```ruby
# No problem - entities have .save()
task.status = 'completed'
task.save
```

### Sequelize (Node.js)
```javascript
// No problem - entities have .save()
task.status = 'completed';
await task.save();
```

---

## MasterRecord Solutions

### Solution 1: **attach()** Method (Recommended)

`attach()` moves the row to this context:

```javascript
const task = await this._taskService.getTask(taskId);
task.status = 'completed';
this._qaContext.attach(task);  // ✅ Tracked here, marked as modified
await this._qaContext.saveChanges();  // ✅ Writes the status
```

The `UPDATE` has the columns you changed. Attaching a row without changes writes all its columns, like Entity Framework's `Update()`.

When the service's own context is still open, `await task.save()` works too: it saves through that context, in a transaction of its own. See [Active Record Pattern](ACTIVE_RECORD_PATTERN.md).

### Solution 2: **Specific Field Changes**

Set the fields in the same call:

```javascript
const task = await this._taskService.getTask(taskId);

// Attach with specific changes
this._qaContext.attach(task, {
    status: 'completed',
    completed_at: new Date().toISOString()
});

await this._qaContext.saveChanges();
```

### Solution 3: **attachAll()** for Multiple Entities

```javascript
const tasks = await this._taskService.getTasks();

// Modify all tasks
tasks.forEach(task => {
    task.status = 'completed';
});

// Attach all at once
this._qaContext.attachAll(tasks);
await this._qaContext.saveChanges();
```

### Solution 4: **update()** Helper

Update by primary key, with no entity in hand:

```javascript
// Reads the row by its key, then sets the fields
await this._qaContext.update('Task', taskId, {
    status: 'completed',
    completed_at: new Date().toISOString()
});

await this._qaContext.saveChanges();
```

To write without reading the row first, use `executeUpdate()`. It runs at once, needs no `saveChanges()`, runs no hooks and returns the number of rows:

```javascript
await this._qaContext.Task.where(t => t.id == $$, taskId)
    .executeUpdate({ status: 'completed' });
```

---

## Complete Example: An Annotation Service

### Before (BROKEN) ❌

```javascript
class AnnotationService {
    constructor() {
        this._qaContext = new QAContext();
        this._taskService = new TaskService();
    }

    async createAnnotation(taskId, data) {
        // Load task from different service
        const task = await this._taskService.getTask(taskId);

        // Create annotation
        const annotation = this._qaContext.Annotation.new();
        annotation.task_id = taskId;
        annotation.data = data;

        // Modify task - tracked by the other context ❌
        task.status = 'completed';

        // Only annotation is saved, not the task ❌
        await this._qaContext.saveChanges();

        return annotation;
    }
}
```

### After (FIXED) ✅

**Option A: Use attach()**

```javascript
class AnnotationService {
    constructor() {
        this._qaContext = new QAContext();
        this._taskService = new TaskService();
    }

    async createAnnotation(taskId, data) {
        // Load task from different service
        const task = await this._taskService.getTask(taskId);

        // Create annotation
        const annotation = this._qaContext.Annotation.new();
        annotation.task_id = taskId;
        annotation.data = data;

        // Modify task
        task.status = 'completed';

        // FIX: Attach detached task ✅
        this._qaContext.attach(task);

        // Both annotation and task are saved ✅
        await this._qaContext.saveChanges();

        return annotation;
    }
}
```

**Option B: Use attach() with specific fields**

```javascript
async createAnnotation(taskId, data) {
    const task = await this._taskService.getTask(taskId);

    // Create annotation
    const annotation = this._qaContext.Annotation.new();
    annotation.task_id = taskId;
    annotation.data = data;

    // Attach with specific changes ✅
    this._qaContext.attach(task, {
        status: 'completed',
        completed_at: new Date().toISOString()
    });

    await this._qaContext.saveChanges();
    return annotation;
}
```

**Option C: Use update() helper**

```javascript
async createAnnotation(taskId, data) {
    // Create annotation
    const annotation = this._qaContext.Annotation.new();
    annotation.task_id = taskId;
    annotation.data = data;

    // Update task by ID ✅
    await this._qaContext.update('Task', taskId, {
        status: 'completed',
        completed_at: new Date().toISOString()
    });

    await this._qaContext.saveChanges();
    return annotation;
}
```

---

## Best Practices

### ✅ DO: Use One Context Per Request

```javascript
// Express middleware
app.use((req, res, next) => {
    req.db = new AppContext();  // One context per request
    res.on('close', () => req.db.close());
    next();
});

// Service uses the request context
class AnnotationService {
    async createAnnotation(db, taskId, data) {
        // Use passed-in context
        const task = await db.Task.findById(taskId);  // Loaded in same context ✅
        task.status = 'completed';  // Already tracked ✅

        const annotation = db.Annotation.new();
        annotation.task_id = taskId;
        annotation.data = data;

        await db.saveChanges();  // Both changes saved ✅
        return annotation;
    }
}

// Controller
app.post('/annotations', async (req, res) => {
    const annotationService = new AnnotationService();
    const annotation = await annotationService.createAnnotation(
        req.db,  // Pass request context ✅
        req.body.taskId,
        req.body.data
    );
    res.json(annotation);
});
```

`res.on('close', …)` also runs when the browser leaves before the answer is ready. If the work goes on after that, close the context in a `finally` around the work instead. [Change Tracking & Context Lifetime](CHANGE_TRACKING_AND_CONTEXT_LIFETIME.md#scoping-a-context-the-memory-bound) has that form, and context pooling.

### ✅ DO: Load in Same Context

```javascript
// ❌ BAD: Different contexts
const taskService = new TaskService();  // Has own context
const qaContext = new QAContext();  // Different context
const task = await taskService.getTask(taskId);  // Loaded in taskService context
task.status = 'completed';
await qaContext.saveChanges();  // Doesn't write the change ❌
```

```javascript
// ✅ GOOD: Same context
const db = new AppContext();
const task = await db.Task.findById(taskId);  // Loaded in db context
task.status = 'completed';  // Already tracked
await db.saveChanges();  // Change saved ✅
```

### ✅ DO: Use attach() for Detached Entities

```javascript
// When you must use entities from different contexts
const task = await externalService.getTask(taskId);  // Detached
task.status = 'completed';
db.attach(task);  // Re-attach ✅
await db.saveChanges();
```

### ✅ DO: Use One Transaction When Services Keep Their Own Contexts

```javascript
await db.transaction(async () => {
    const task = await taskService.getTask(taskId);  // the service has its own context
    task.status = 'completed';
    await task.save();

    const annotation = db.Annotation.new();
    annotation.task_id = taskId;
    await db.saveChanges();
});
```

Contexts with the same database settings share the transaction, so both changes are saved or neither is. See [Transactions](../readme.md#transactions).

### ❌ DON'T: Modify Detached Entities Without Attaching

```javascript
// ❌ BAD
const task = await someService.getTask(taskId);
task.status = 'completed';
await db.saveChanges();  // Doesn't write the task
```

```javascript
// ✅ GOOD
const task = await someService.getTask(taskId);
task.status = 'completed';
db.attach(task);  // Attach first!
await db.saveChanges();
```

---

## Comparison Table

| ORM | Method | Example |
|-----|--------|---------|
| **Entity Framework** | `context.Update(entity)` | `context.Update(task);` |
| **Hibernate** | `session.merge(entity)` | `session.merge(task);` |
| **Active Record** | `entity.save()` | `task.save` |
| **Sequelize** | `entity.save()` | `await task.save()` |
| **MasterRecord** | `context.attach(entity)` or `entity.save()` | `db.attach(task);` |

---

## API Reference

### attach(entity, changes?)

Move an entity to this context and mark it as modified. Nothing is written until `saveChanges()`.

**Parameters:**
- `entity` - The detached entity. Its table must be in this context's database
- `changes` (optional) - Object with field values to set

**Returns:** The attached entity

**Throws** for `null`, a plain object, and a row returned by `insert()`: these carry no model.

An entity read with `asNoTracking()` can be attached, but its changes are not written. Read it without `asNoTracking()`, or use `update()`.

**Example:**
```javascript
// Write the columns that changed (all columns when none did)
db.attach(task);

// Attach with specific changes
db.attach(task, { status: 'completed' });
```

### attachAll(entities)

Attach multiple entities at once.

**Parameters:**
- `entities` - Array of detached entities

**Returns:** Array of attached entities

**Example:**
```javascript
const tasks = await getTasks();
tasks.forEach(t => t.status = 'completed');
db.attachAll(tasks);
await db.saveChanges();
```

### update(entityName, primaryKey, changes)

Read an entity by primary key, set fields and track it. Nothing is written until `saveChanges()`.

**Parameters:**
- `entityName` - Name of entity (e.g., 'Task')
- `primaryKey` - Primary key value
- `changes` - Object with field changes

**Returns:** A promise of the attached entity

**Throws** `EntityValidationError` when no row has this key.

**Example:**
```javascript
await db.update('Task', taskId, {
    status: 'completed',
    completed_at: new Date().toISOString()
});
await db.saveChanges();
```

---

## Troubleshooting

### Changes not saving?

**Check:**
1. What does this context know about the entity? `console.log(db.entry(entity).state)`: `'modified'` is written by the next `saveChanges()`, `'track'` has no changes, `'detached'` is not tracked here
2. Is the field marked as changed? `console.log(db.entry(entity).isModified('status'))`
3. Does this context have anything to save? `console.log(db.hasChanges())`

**Fix:**
```javascript
// If not tracked here, attach it
if (db.entry(entity).state === 'detached') {
    db.attach(entity);
}
```

### "Entity must have __entity metadata" error?

**Cause:** Entity wasn't loaded through MasterRecord

**Fix:**
```javascript
// ❌ BAD: Plain object
const task = { id: 1, status: 'completed' };
db.attach(task);  // Error!
```

```javascript
// ✅ GOOD: Load through MasterRecord
await db.update('Task', 1, { status: 'completed' });
await db.saveChanges();
```

---

## Summary

**The detached entity problem** happens when:
1. Entity loaded in one context
2. Passed to different context/service
3. Modified
4. saveChanges() called but doesn't see modification

**Solutions:**
1. ✅ Use the **same context** throughout a request, and pass it to services (best practice)
2. ✅ Use **`attach()`** to move an entity to the context that saves
3. ✅ Use **`entity.save()`** to save through the context that loaded it
4. ✅ Use **`update()`** when you have only the key

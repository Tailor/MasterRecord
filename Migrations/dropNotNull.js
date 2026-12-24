/**
 * schema.dropNotNull(): make existing columns optional in place, on every
 * engine, without touching anything else.
 *
 * Only the NOT NULL requirement changes. The column's type, default,
 * collation, generated expression, comment, data and every other column stay
 * exactly as they are, and the column need not be declared on any model: the
 * live table is the only source read.
 *
 *   PostgreSQL  ALTER TABLE … ALTER COLUMN … DROP NOT NULL (one statement for
 *               all the columns, so it is atomic).
 *   MySQL       MODIFY COLUMN with the column's own definition from SHOW CREATE
 *               TABLE, `NOT NULL` replaced by `NULL` and nothing else changed;
 *               the result is compared with information_schema and put back if
 *               anything but the nullability moved.
 *   SQLite      ALTER TABLE … ALTER COLUMN … DROP NOT NULL where the SQLite
 *               library has it (3.53+). Older libraries get the documented
 *               no-rewrite procedure (sqlite.org/lang_altertable.html, "making
 *               other kinds of table schema changes"): the table's CREATE text
 *               is edited in sqlite_schema under writable_schema, schema_version
 *               is bumped and the table is integrity-checked, all in one
 *               transaction (a savepoint inside the migration's). No row is
 *               copied and no table is dropped, so ON DELETE CASCADE children
 *               can never be emptied. A definition the editor does not
 *               recognise is refused, never guessed at.
 *
 * A column that is already nullable, or does not exist (nor its table), is
 * skipped and reported in the return value — re-running is safe.
 */

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function checkIdent(kind, value) {
    if (typeof value !== 'string' || !IDENT.test(value)) {
        throw new Error(`masterrecord: dropNotNull — invalid ${kind} ${JSON.stringify(value)} (letters, digits and underscores only).`);
    }
}

/** Normalize `{ tableName, name | names }` into `{ tableName, names[] }`. */
export function normalizeDropNotNullSpec(spec) {
    if (!spec || typeof spec !== 'object') {
        throw new Error(`masterrecord: dropNotNull requires { tableName, name } (name may be a list), got ${JSON.stringify(spec)}`);
    }
    const tableName = spec.tableName;
    let names = spec.names !== undefined ? spec.names : spec.name;
    if (typeof names === 'string') names = [names];
    if (!tableName || !Array.isArray(names) || names.length === 0) {
        throw new Error(`masterrecord: dropNotNull requires { tableName, name } (name may be a list), got ${JSON.stringify(spec)}`);
    }
    checkIdent('table name', tableName);
    for (const n of names) checkIdent('column name', n);
    return { tableName, names: [...new Set(names)] };
}

// ---------------------------------------------------------------------------
// SQL text tokenizer, shared by the SQLite schema edit, the MySQL MODIFY and plannedSchema.js.
// Produces tokens with their source offsets; whitespace and comments are
// skipped but never re-written (the text between tokens is kept verbatim).
// ---------------------------------------------------------------------------
export function tokenize(sql, { backslashEscapes = false, brackets = true, dollarQuotes = false } = {}) {
    const tokens = [];
    let i = 0;
    const n = sql.length;
    while (i < n) {
        const c = sql[i];
        const next = sql[i + 1];
        if (/\s/.test(c)) { i++; continue; }
        if (c === '-' && next === '-') {
            const end = sql.indexOf('\n', i + 2);
            i = end < 0 ? n : end + 1;
            continue;
        }
        if (c === '/' && next === '*') {
            const end = sql.indexOf('*/', i + 2);
            if (end < 0) throw new Error('unterminated comment');
            i = end + 2;
            continue;
        }
        const tag = dollarQuotes && c === '$' && /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 65));
        if (tag) {
            const end = sql.indexOf(tag[0], i + tag[0].length);
            if (end < 0) throw new Error('unterminated quoted text');
            tokens.push({ kind: 'string', quoted: true, value: sql.slice(i + tag[0].length, end), start: i, end: end + tag[0].length });
            i = end + tag[0].length;
            continue;
        }
        if (c === "'" || c === '"' || c === '`' || (brackets && c === '[')) {
            const close = c === '[' ? ']' : c;
            let j = i + 1;
            for (;;) {
                if (j >= n) throw new Error('unterminated quoted text');
                const d = sql[j];
                if (backslashEscapes && d === '\\' && close === "'") { j += 2; continue; }
                if (d === close) {
                    if (close !== ']' && sql[j + 1] === close) { j += 2; continue; }
                    break;
                }
                j++;
            }
            const raw = sql.slice(i, j + 1);
            const inner = raw.slice(1, -1);
            tokens.push({
                kind: c === "'" ? 'string' : 'ident',
                quoted: true,
                value: close === ']' ? inner : inner.split(close + close).join(close),
                start: i,
                end: j + 1,
            });
            i = j + 1;
            continue;
        }
        if (/[A-Za-z_0-9$]/.test(c)) {
            let j = i + 1;
            while (j < n && /[A-Za-z_0-9$]/.test(sql[j])) j++;
            tokens.push({ kind: 'word', quoted: false, value: sql.slice(i, j), start: i, end: j });
            i = j;
            continue;
        }
        tokens.push({ kind: 'punct', value: c, start: i, end: i + 1 });
        i++;
    }
    return tokens;
}

/** How tokenize() reads the SQL of an engine. */
export const syntaxOf = (dialect) => ({ backslashEscapes: dialect === 'mysql', brackets: dialect === 'sqlite', dollarQuotes: dialect === 'postgres' });

/** The names and words in a piece of SQL, in small letters; none when it cannot be read. */
export function wordsOf(sql) {
    try { return new Set(tokenize(String(sql)).filter(t => t.kind !== 'string').map(t => t.value.toLowerCase())); } catch { return new Set(); }
}

const isWord = (t, w) => t && t.kind === 'word' && t.value.toUpperCase() === w;

/**
 * Find the NOT NULL clauses of one column definition (tokens at nesting depth
 * 0 relative to the definition). Returns [{ start, end }] source ranges that
 * cover `[CONSTRAINT name] NOT NULL [ON CONFLICT action]`.
 */
export function notNullRanges(tokens) {
    const ranges = [];
    let depth = 0;
    for (let k = 0; k < tokens.length; k++) {
        const t = tokens[k];
        if (t.kind === 'punct' && t.value === '(') { depth++; continue; }
        if (t.kind === 'punct' && t.value === ')') { depth--; continue; }
        if (depth !== 0) continue;
        if (isWord(t, 'NOT') && isWord(tokens[k + 1], 'NULL')) {
            let first = k;
            let last = k + 1;
            if (k >= 2 && isWord(tokens[k - 2], 'CONSTRAINT')) first = k - 2;
            if (isWord(tokens[last + 1], 'ON') && isWord(tokens[last + 2], 'CONFLICT') && tokens[last + 3] && tokens[last + 3].kind === 'word') {
                last += 3;
            }
            ranges.push({ start: tokens[first].start, end: tokens[last].end, notStart: t.start, nullEnd: tokens[k + 1].end });
            k = last;
        }
    }
    return ranges;
}

/**
 * Split a CREATE TABLE statement into its top-level definitions.
 * Returns [{ start, end, tokens }] with offsets into `sql`.
 */
export function tableDefinitions(sql, syntax) {
    const tokens = tokenize(sql, syntax);
    const open = tokens.findIndex(t => t.kind === 'punct' && t.value === '(');
    if (open < 0) throw new Error('no column list');
    const defs = [];
    let depth = 0;
    let current = [];
    for (let k = open + 1; k < tokens.length; k++) {
        const t = tokens[k];
        if (t.kind === 'punct' && t.value === '(') depth++;
        if (t.kind === 'punct' && t.value === ')') {
            if (depth === 0) { defs.push(current); return defs.filter(d => d.length); }
            depth--;
        }
        if (depth === 0 && t.kind === 'punct' && t.value === ',') { defs.push(current); current = []; continue; }
        current.push(t);
    }
    throw new Error('unbalanced column list');
}

const TABLE_CONSTRAINT_WORDS = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN']);

/** Is this one of tableDefinitions() a clause of the table, and not a column? SQLite takes a column named key without quotes. */
export const isTableClause = (def) => !def[0].quoted && TABLE_CONSTRAINT_WORDS.has(def[0].value.toUpperCase());

/**
 * Remove the NOT NULL clause(s) of `names` from a SQLite CREATE TABLE text.
 * Throws when a column's definition is not recognised (no NOT NULL clause to
 * remove where PRAGMA says the column is NOT NULL).
 */
export function sqliteCreateWithoutNotNull(sql, names) {
    const wanted = new Map(names.map(n => [n.toLowerCase(), n]));
    const cuts = [];
    const found = new Set();
    for (const def of tableDefinitions(sql)) {
        const head = def[0];
        if (!head) continue;
        if (isTableClause(def)) continue;
        if (head.kind !== 'word' && head.kind !== 'ident') continue;
        const key = head.value.toLowerCase();
        if (!wanted.has(key)) continue;
        const ranges = notNullRanges(def.slice(1));
        if (!ranges.length) {
            throw new Error(`masterrecord: dropNotNull — could not find the NOT NULL clause of column '${wanted.get(key)}' in its SQLite definition; nothing was changed.`);
        }
        found.add(key);
        cuts.push(...ranges);
    }
    for (const [key, name] of wanted) {
        if (!found.has(key)) throw new Error(`masterrecord: dropNotNull — could not find the definition of column '${name}' in the SQLite table text; nothing was changed.`);
    }
    // Cut from the end so earlier offsets stay valid; take the whitespace
    // before each clause with it so the text reads as if it was never there.
    cuts.sort((a, b) => b.start - a.start);
    let out = sql;
    for (const r of cuts) {
        let from = r.start;
        while (from > 0 && /[ \t]/.test(out[from - 1])) from--;
        out = out.slice(0, from) + out.slice(r.end);
    }
    return out;
}

// ---------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------
const columnShape = (c) => JSON.stringify([c.name, c.type, c.dflt_value, c.pk, c.hidden]);

/** ALTER TABLE … ALTER COLUMN … DROP NOT NULL and … DROP CONSTRAINT arrived in SQLite 3.53.0. */
export function sqliteDropsConstraints(db) {
    const v = String(db.prepare('SELECT sqlite_version() AS v').get().v).split('.').map(Number);
    return v[0] > 3 || (v[0] === 3 && (v[1] > 53 || (v[1] === 53 && v[2] >= 0)));
}

/** The CREATE text of a table. */
export function sqliteCreateText(db, tableName, op) {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(tableName);
    if (!row || !row.sql) throw new Error(`masterrecord: ${op} — cannot read the CREATE text of '${tableName}'; nothing was changed.`);
    return row.sql;
}

/**
 * Put `edited` in the place of a table's CREATE text (see the head of this file).
 * `verify` looks at the result and throws when it is not as meant; then nothing changes.
 */
export function sqliteEditTable(db, tableName, original, edited, verify, op) {
    const writable = db.pragma('writable_schema', { simple: true });
    // better-sqlite3 runs SQLite in defensive mode, which forbids writing
    // sqlite_schema; lift it for this one synchronous edit only.
    db.unsafeMode(true);
    try {
        db.transaction(() => {
            const version = db.pragma('schema_version', { simple: true });
            db.pragma('writable_schema = ON');
            const upd = db.prepare("UPDATE sqlite_schema SET sql = ? WHERE type = 'table' AND name = ? AND sql = ?").run(edited, tableName, original);
            if (upd.changes !== 1) throw new Error(`masterrecord: ${op} — '${tableName}' changed while it was being edited; nothing was changed.`);
            db.pragma(`schema_version = ${version + 1}`);
            db.pragma('writable_schema = RESET');
            try {
                verify();
            } catch (e) {
                throw new Error(`masterrecord: ${op} — the edited schema of '${tableName}' did not check out (${e.message}); nothing was changed.`, { cause: e });
            }
            const check = db.prepare(`PRAGMA integrity_check("${tableName}")`).all().map(r => Object.values(r)[0]);
            if (check.length !== 1 || check[0] !== 'ok') {
                throw new Error(`masterrecord: ${op} — SQLite integrity_check of '${tableName}' failed (${check.slice(0, 3).join('; ')}); nothing was changed.`);
            }
        })();
    } finally {
        try { db.pragma(`writable_schema = ${writable ? 'ON' : 'OFF'}`); }
        finally { db.unsafeMode(false); }
    }
}

export function sqliteDropNotNull(db, tableName, names, { method = 'auto' } = {}) {
    const info = db.prepare(`PRAGMA table_xinfo("${tableName}")`).all();
    const result = { tableName, changed: [], skipped: [], method: null };
    if (!info.length) {
        for (const name of names) result.skipped.push({ name, reason: 'table does not exist' });
        return result;
    }
    const todo = [];
    for (const name of names) {
        const col = info.find(c => c.name.toLowerCase() === name.toLowerCase());
        if (!col) { result.skipped.push({ name, reason: 'column does not exist' }); continue; }
        if (col.pk) throw new Error(`masterrecord: dropNotNull — '${tableName}.${name}' is part of the primary key; a key column cannot be made optional.`);
        if (!col.notnull) { result.skipped.push({ name, reason: 'already nullable' }); continue; }
        todo.push(col.name);
    }
    if (!todo.length) return result;

    const before = new Map(info.map(c => [c.name, c]));
    const verify = () => {
        const after = db.prepare(`PRAGMA table_xinfo("${tableName}")`).all();
        if (after.length !== info.length) throw new Error('the column list changed');
        for (const c of after) {
            const b = before.get(c.name);
            if (!b || columnShape(b) !== columnShape(c)) throw new Error(`column '${c.name}' changed`);
            const shouldBeNull = todo.includes(c.name);
            if (shouldBeNull ? c.notnull !== 0 : c.notnull !== b.notnull) throw new Error(`nullability of '${c.name}' is not as intended`);
        }
    };

    const useAlter = method === 'alter' || (method === 'auto' && sqliteDropsConstraints(db));
    if (useAlter) {
        db.transaction(() => {
            for (const name of todo) db.prepare(`ALTER TABLE "${tableName}" ALTER COLUMN "${name}" DROP NOT NULL`).run();
            verify();
        })();
        result.method = 'alter';
        result.changed.push(...todo);
        return result;
    }
    if (method !== 'auto' && method !== 'schema-edit') {
        throw new Error(`masterrecord: dropNotNull — unknown sqliteMethod '${method}' (use 'auto', 'alter' or 'schema-edit').`);
    }

    const original = sqliteCreateText(db, tableName, 'dropNotNull');
    let edited;
    try {
        edited = sqliteCreateWithoutNotNull(original, todo);
    } catch (e) {
        if (/^masterrecord:/.test(e.message)) throw e;
        throw new Error(`masterrecord: dropNotNull — the CREATE text of '${tableName}' was not recognised (${e.message}); nothing was changed.`, { cause: e });
    }

    sqliteEditTable(db, tableName, original, edited, verify, 'dropNotNull');
    result.method = 'schema-edit';
    result.changed.push(...todo);
    return result;
}

// ---------------------------------------------------------------------------
// MySQL
// ---------------------------------------------------------------------------
const MYSQL_COLUMN_SQL = `SELECT COLUMN_NAME AS name, IS_NULLABLE AS is_nullable, COLUMN_TYPE AS column_type,
    COLUMN_DEFAULT AS column_default, EXTRA AS extra, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation,
    COLUMN_COMMENT AS comment, GENERATION_EXPRESSION AS generation, ORDINAL_POSITION AS position
  FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`;
const mysqlShape = (c) => JSON.stringify([c.name, c.column_type, c.column_default, c.extra, c.charset, c.collation, c.comment, c.generation, Number(c.position)]);

/** The column's definition line from SHOW CREATE TABLE (without the trailing comma). */
export function mysqlColumnLine(createSql, name) {
    for (const line of createSql.split('\n')) {
        const m = /^\s*`((?:[^`]|``)+)`\s+(.*?),?\s*$/.exec(line);
        if (m && m[1].replace(/``/g, '`').toLowerCase() === name.toLowerCase()) {
            return { name: m[1].replace(/``/g, '`'), definition: m[2] };
        }
    }
    return null;
}

export function mysqlDefinitionWithNull(definition) {
    const ranges = notNullRanges(tokenize(definition, { backslashEscapes: true }));
    if (!ranges.length) return null;
    let out = definition;
    for (const r of [...ranges].sort((a, b) => b.notStart - a.notStart)) {
        out = out.slice(0, r.notStart) + 'NULL' + out.slice(r.nullEnd);
    }
    return out;
}

/** The same definition with another type. A text keeps its character set and collation, which no other type has. */
export function mysqlDefinitionWithType(definition, type) {
    const tokens = tokenize(definition, { backslashEscapes: true });
    const isWord = (t, word) => !!t && t.kind === 'word' && t.value.toUpperCase() === word;
    let at = 1;
    if (tokens[1]?.value === '(') while (tokens[at - 1].value !== ')') at++;
    while (isWord(tokens[at], 'UNSIGNED') || isWord(tokens[at], 'ZEROFILL')) at++;
    const isText = /char|text/i.test(type);
    while (!isText && (isWord(tokens[at], 'COLLATE') || isWord(tokens[at], 'CHARACTER'))) at += isWord(tokens[at], 'COLLATE') ? 2 : 3;
    return `${type}${tokens[at] ? ` ${definition.slice(tokens[at].start)}` : ''}`;
}

export async function mysqlDropNotNull(query, execute, tableName, names) {
    const result = { tableName, changed: [], skipped: [], method: 'modify' };
    const cols = await query(MYSQL_COLUMN_SQL, [tableName]);
    if (!cols.length) {
        for (const name of names) result.skipped.push({ name, reason: 'table does not exist' });
        return result;
    }
    const pk = new Set((await query(
        `SELECT COLUMN_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY'`,
        [tableName])).map(r => r.name.toLowerCase()));
    const todo = [];
    for (const name of names) {
        const col = cols.find(c => c.name.toLowerCase() === name.toLowerCase());
        if (!col) { result.skipped.push({ name, reason: 'column does not exist' }); continue; }
        if (String(col.is_nullable).toUpperCase() === 'YES') { result.skipped.push({ name, reason: 'already nullable' }); continue; }
        if (pk.has(col.name.toLowerCase())) throw new Error(`masterrecord: dropNotNull — '${tableName}.${name}' is part of the primary key; a key column cannot be made optional.`);
        todo.push(col);
    }
    if (!todo.length) return result;

    const created = await query(`SHOW CREATE TABLE \`${tableName}\``, []);
    const createSql = created && created[0] && (created[0]['Create Table'] || Object.values(created[0])[1]);
    if (!createSql) throw new Error(`masterrecord: dropNotNull — cannot read SHOW CREATE TABLE for '${tableName}'; nothing was changed.`);
    const plan = todo.map(col => {
        const line = mysqlColumnLine(createSql, col.name);
        const relaxed = line && mysqlDefinitionWithNull(line.definition);
        if (!relaxed) throw new Error(`masterrecord: dropNotNull — the MySQL definition of '${tableName}.${col.name}' was not recognised; nothing was changed.`);
        return { col, original: line.definition, relaxed };
    });

    const before = new Map(cols.map(c => [c.name, c]));
    // One ALTER for all the columns: MySQL applies it as a whole or not at all.
    const modify = (which) => `ALTER TABLE \`${tableName}\` ` + plan.map(p => `MODIFY COLUMN \`${p.col.name}\` ${p[which]}`).join(', ');
    await execute(modify('relaxed'));
    const after = await query(MYSQL_COLUMN_SQL, [tableName]);
    const problems = [];
    if (after.length !== cols.length) problems.push('the column list changed');
    for (const c of after) {
        const b = before.get(c.name);
        if (!b || mysqlShape(b) !== mysqlShape(c)) { problems.push(`column '${c.name}' changed`); continue; }
        const target = plan.some(p => p.col.name === c.name);
        const nullable = String(c.is_nullable).toUpperCase();
        if (target ? nullable !== 'YES' : nullable !== String(b.is_nullable).toUpperCase()) problems.push(`nullability of '${c.name}' is not as intended`);
    }
    if (problems.length) {
        try { await execute(modify('original')); } catch { /* reported below */ }
        throw new Error(`masterrecord: dropNotNull — MySQL changed more than the nullability of '${tableName}' (${problems.join('; ')}); the original definition was restored.`);
    }
    result.changed.push(...plan.map(p => p.col.name));
    return result;
}

// ---------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------
const PG_COLUMN_SQL = `SELECT a.attname AS name, a.attnotnull AS notnull, format_type(a.atttypid, a.atttypmod) AS type,
    pg_get_expr(d.adbin, d.adrelid) AS dflt, a.attidentity AS identity, a.attgenerated AS generated,
    a.attcollation::int AS collation, a.attnum AS position
  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = to_regclass(quote_ident($1)) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`;
const pgShape = (c) => JSON.stringify([c.name, c.type, c.dflt, c.identity, c.generated, Number(c.collation), Number(c.position)]);

export async function postgresDropNotNull(query, execute, tableName, names) {
    const result = { tableName, changed: [], skipped: [], method: 'alter' };
    const cols = await query(PG_COLUMN_SQL, [tableName]);
    if (!cols.length) {
        for (const name of names) result.skipped.push({ name, reason: 'table does not exist' });
        return result;
    }
    const pk = new Set((await query(
        `SELECT a.attname AS name FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
          WHERE i.indrelid = to_regclass(quote_ident($1)) AND i.indisprimary`, [tableName])).map(r => r.name));
    const todo = [];
    for (const name of names) {
        // PostgreSQL identifiers are case-sensitive once quoted, which is how
        // masterrecord creates them: match exactly.
        const col = cols.find(c => c.name === name);
        if (!col) { result.skipped.push({ name, reason: 'column does not exist' }); continue; }
        if (!col.notnull) { result.skipped.push({ name, reason: 'already nullable' }); continue; }
        if (pk.has(col.name)) throw new Error(`masterrecord: dropNotNull — '${tableName}.${name}' is part of the primary key; a key column cannot be made optional.`);
        todo.push(col.name);
    }
    if (!todo.length) return result;
    await execute(`ALTER TABLE "${tableName}" ` + todo.map(n => `ALTER COLUMN "${n}" DROP NOT NULL`).join(', '));
    const after = await query(PG_COLUMN_SQL, [tableName]);
    const before = new Map(cols.map(c => [c.name, c]));
    for (const c of after) {
        const b = before.get(c.name);
        if (!b || pgShape(b) !== pgShape(c)) throw new Error(`masterrecord: dropNotNull — PostgreSQL changed column '${tableName}.${c.name}' unexpectedly.`);
        if (todo.includes(c.name) && c.notnull) throw new Error(`masterrecord: dropNotNull — '${tableName}.${c.name}' is still NOT NULL.`);
    }
    result.changed.push(...todo);
    return result;
}

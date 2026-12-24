/**
 * The foreign keys of a table: those that its class says, and those in the database.
 */
import { columnOf } from './ddlClauses.js';
import { tokenize, syntaxOf, tableDefinitions, isTableClause } from './dropNotNull.js';
import { clausesOf } from './checks.js';
import { linkToOwner } from '../parentLinks.js';

/** The table that the foreign key of a belongsTo() points at. The context names it when the relation has another name for it. */
export const parentTableOf = (field) => field.parentTable || field.foreignTable;

/** The class that a relation means: by its table, by its own name when the table has a prefix, or as a type kept in the table of another. */
const classOf = (entities, name) => entities.find(e => e.__name === name) || entities.find(e => e.__modelName === name)
    || entities.find(e => e.__tph && [...e.__tph.derived.values()].some(type => type.__tph.typeName === name));

const keyOf = (entity) => {
    const [name, field] = Object.entries(entity || {}).find(([, f]) => f && typeof f === 'object' && f.primary === true) || [];
    return field ? field.name || name : 'id';
};

/** Does the parent's hasMany() or hasOne() of the rows with this key say stopCascadeOnDelete()? A snapshot has no lists: see withRulesOfParents(). */
function parentStops(entities, parent, child, column) {
    return Object.entries(parent || {}).some(([key, list]) => !key.startsWith('__') && !!list && list.cascadeOnDelete === false && ['hasMany', 'hasOne'].includes(list.type)
        && classOf(entities, list.foreignTable || key) === child && linkToOwner(parent, child, list)?.column === column);
}

/**
 * The foreign key of one belongsTo(), or null: { tableName, column, refTable, refColumn, onDelete, name }.
 * As onDelete() says, stopCascadeOnDelete() here or at the parent's hasMany(), and
 * excludeForeignKeyFromMigrations().
 */
export function foreignKeyOf(entities, field, tableName) {
    if (!field || typeof field !== 'object' || field.relationshipType !== 'belongsTo' || !field.foreignTable || field.fkConstraint === false) return null;
    const all = (entities || []).filter(Boolean);
    const column = columnOf(field), refTable = parentTableOf(field);
    const parent = all.find(e => e.__name === refTable);
    const stops = field.cascadeOnDelete === false || parentStops(all, parent, all.find(e => e.__name === tableName), column);
    return { tableName, column, refTable, refColumn: keyOf(parent), onDelete: field.onDelete || (!stops ? 'CASCADE' : field.nullable ? 'SET NULL' : 'RESTRICT'), name: `fk_${tableName}_${column}` };
}

/** The classes with what a parent says about the keys of its children at those keys, for a snapshot and the migrations made from it. */
export function withRulesOfParents(entities) {
    const all = (entities || []).filter(Boolean);
    return entities.map((entity) => {
        const stopped = Object.entries(entity || {}).filter(([key, field]) => !key.startsWith('__') && field && field.relationshipType === 'belongsTo' && field.cascadeOnDelete !== false
            && parentStops(all, all.find(e => e.__name === parentTableOf(field)), entity, columnOf(field)));
        return stopped.length ? { ...entity, ...Object.fromEntries(stopped.map(([key, field]) => [key, { ...field, cascadeOnDelete: false }])) } : entity;
    });
}

/** Those of a class, each once. */
export function foreignKeysOfClass(entities, entity) {
    const keys = Object.entries(entity || {}).filter(([key]) => key !== 'indexes' && !key.startsWith('__')).map(([, field]) => foreignKeyOf(entities, field, entity.__name)).filter(Boolean);
    return keys.filter((key, at) => keys.findIndex(other => other.column === key.column && other.refTable === key.refTable) === at);
}

/** Where a key points, from its text after REFERENCES: { refTable, onDelete }. */
function target(tokens) {
    const word = (t) => (t && t.kind === 'word' ? t.value.toUpperCase() : '');
    let at = tokens.findIndex(t => word(t) === 'REFERENCES') + 1;
    while (tokens[at + 1]?.value === '.') at += 2;                       // the schema of the table
    const on = tokens.findIndex((t, i) => i > at && word(t) === 'ON' && word(tokens[i + 1]) === 'DELETE') + 2;
    const rule = on < 2 ? 'NO ACTION' : ['SET', 'NO'].includes(word(tokens[on])) ? `${word(tokens[on])} ${word(tokens[on + 1])}` : word(tokens[on]);
    return { refTable: tokens[at]?.value ?? null, onDelete: rule };
}

/** The same for `FOREIGN KEY (…) REFERENCES …` as PostgreSQL and our own statements have it. */
export const targetIn = (sql, dialect) => target(tokenize(sql, syntaxOf(dialect)));

/**
 * All foreign keys in the text of a SQLite table, on their own and in the definition of a column:
 * { name (or null), columns, refTable, onDelete, start, end, inline }.
 */
export function keysIn(sql) {
    return tableDefinitions(sql).flatMap(def => {
        const own = isTableClause(def);
        // A clause of the table reads as that of a column without its name.
        const tokens = own ? [null, ...def] : def;
        if (own) {
            const open = def.findIndex((t, i) => t.value === '(' && String(def[i - 1]?.value).toUpperCase() === 'KEY' && String(def[i - 2]?.value).toUpperCase() === 'FOREIGN');
            if (open < 0) return [];
            const columns = def.slice(open + 1, def.findIndex((t, i) => i > open && t.kind === 'punct' && t.value === ')')).filter(t => t.kind !== 'punct').map(t => t.value);
            const named = def[0].kind === 'word' && !def[0].quoted && def[0].value.toUpperCase() === 'CONSTRAINT';
            return [{ name: named ? def[1].value : null, columns, ...target(def), start: def[0].start, end: def.at(-1).end, inline: false }];
        }
        return clausesOf(tokens).filter(c => c.kind === 'REFERENCES').map(c => ({
            name: c.name, columns: [def[0].value], ...target(def.slice(c.from, c.to)), start: def[c.from].start, end: def[c.to - 1].end, inline: true,
        }));
    });
}

/** The text of a SQLite table without these keys, as keysIn() has them. */
export function withoutKeys(sql, keys) {
    let text = sql;
    for (const { inline, start, end } of [...keys].sort((a, b) => b.start - a.start)) text = text.slice(0, start).replace(inline ? /\s*$/ : /,\s*$/, '') + text.slice(end);
    return text;
}

/** The text of a SQLite table with one more clause after all others. */
export function withClause(sql, clause) {
    const end = tableDefinitions(sql).at(-1).at(-1).end;
    return `${sql.slice(0, end)}, ${clause}${sql.slice(end)}`;
}

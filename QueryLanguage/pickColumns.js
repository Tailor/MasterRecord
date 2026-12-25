// The columns named in pick(): a whole column, the first characters of a text
// column, or how long its text is. Shared by plain queries and joins.
//
//   c => c.title                       the column
//   c => c.story.slice(0, 300)         characters 0 to 299, cut by the database
//   c => c.story.length                the number of characters, counted by the database
//   c => c                             every column of the table (1.62.0)
//   { at: 'c => c.due_at ?? c.made_at' }, { mine: ['c => c.owner_id == $$', me] }
//                                      a value, or whether a condition holds (1.62.0)
//
// slice() and length are for text columns, so a list can show a preview without
// loading whole texts. The database counts characters where JavaScript counts
// UTF-16 units: an emoji is one here and two in JavaScript. NULL stays null.

import FieldTransformer from '../Entity/fieldTransformer.js';
import { ConditionValue, readRowValue } from './rowValue.js';

const NUMERIC_TYPES = new Set(['integer', 'bigint', 'float', 'decimal']);
const TEXT_TYPES = new Set(['string', 'text', 'mediumtext', 'longtext']);
const ID = '[A-Za-z_$][\\w$]*';
/** 'c => c' */
const WHOLE_ROW = new RegExp(`^\\s*\\(?\\s*(${ID})\\s*\\)?\\s*=>\\s*\\1\\s*$`);
const COLUMN = new RegExp(`^\\s*(?:\\(\\s*(${ID})\\s*\\)|(${ID}))\\s*=>\\s*(${ID})\\s*\\.\\s*(${ID})\\s*([\\s\\S]*)$`);

/** The lambda without parentheses around its body, or a final semicolon. */
function bare(lambda){
    let text = String(lambda).trim().replace(/;$/, '');
    for(let m; (m = /^([\s\S]*?=>)\s*\(([\s\S]*)\)\s*$/.exec(text)) && balanced(m[2]); ) text = m[1] + m[2];
    return text;
}

function balanced(text){
    let depth = 0;
    for(const ch of text){
        if(ch === '(') depth++;
        else if(ch === ')' && --depth < 0) return false;
    }
    return depth === 0;
}

/** 'c => c.story.slice(0, 300)' -> { alias: 'c', field: 'story', part: { kind: 'slice', start: 0, length: 300 } }. */
export function readColumn(lambda, method){
    const text = bare(lambda);
    const m = COLUMN.exec(text);
    if(!m || (m[1] || m[2]) !== m[3]){
        throw new Error(`masterrecord: ${method}('${lambda}') needs a lambda that names one column, such as 'b => b.id'.`);
    }
    return { alias: m[3], field: m[4], part: readPart(m[5].trim(), lambda, method) };
}

function readPart(rest, lambda, method){
    if(!rest) return null;
    if(method === 'pick'){
        if(/^\.\s*length$/.test(rest)) return { kind: 'length' };
        const m = /^\.\s*slice\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*,?\s*)?\)$/.exec(rest);
        if(m){
            const start = Number(m[1]);
            return { kind: 'slice', start, length: m[2] === undefined ? null : Math.max(0, Number(m[2]) - start) };
        }
        throw new Error(`masterrecord: pick('${lambda}') — after the column it can read .length or .slice(start, end) with whole numbers, such as 'c => c.story.slice(0, 300)'.`);
    }
    throw new Error(`masterrecord: ${method}('${lambda}') takes a column as it is; '${rest}' would be ignored.`);
}

/** A column, a part of one, or what readRowValue() makes of the lambda. */
function readNamed(lambda, values){
    if(!values.length && !/\$\$/.test(String(lambda))){
        try { return readColumn(lambda, 'pick'); }
        catch(error){
            let value;
            try { value = readRowValue(lambda, [], 'pick'); }
            catch { throw error; }
            // A condition compares something. What only calls a function is neither that nor a value.
            if(value instanceof ConditionValue && !/[=<>!]|\.(?:any|i?like)\s*\(/.test(bare(lambda).replace('=>', ''))) throw error;
            return { value };
        }
    }
    return { value: readRowValue(lambda, values, 'pick') };
}

/**
 * pick()'s arguments as [{ name, alias, field, part }] or, for one worked out from the row, [{ name, value }].
 * Objects name their columns.
 *
 * `columnsOf(alias)`: every column of a table, for 'c => c'. One that is named beside it takes the place of the
 * table's column of that name. Without `columnsOf` there are only columns, no whole tables and no values.
 */
export function readPicks(specs, columnsOf = null){
    const picks = [];
    for(const spec of specs.flat()){
        const all = columnsOf && spec && typeof spec !== 'object' && WHOLE_ROW.exec(bare(spec));
        if(all){
            for(const column of columnsOf(all[1])) picks.push({ ...column, alias: all[1], isOfAll: true });
        } else if(spec && typeof spec === 'object'){
            for(const [name, given] of Object.entries(spec)){
                if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`masterrecord: pick() — '${name}' is not a valid name.`);
                const [lambda, ...values] = [].concat(given);
                if(!columnsOf && values.length) throw new Error(`masterrecord: '${name}' takes one column here, such as 'c => c.title'.`);
                picks.push({ name, ...(columnsOf ? readNamed(lambda, values) : readColumn(lambda, 'pick')) });
            }
        } else {
            const column = readColumn(spec, 'pick');
            if(column.part) throw new Error(`masterrecord: pick('${spec}') — give it a name: pick({ ${column.field}_${column.part.kind === 'length' ? 'length' : 'start'}: ${spec} }).`);
            picks.push({ name: column.field, ...column });
        }
    }
    if(!picks.length) throw new Error("masterrecord: pick() needs at least one column, such as 'c => c.title'.");
    const named = new Set(picks.filter(p => !p.isOfAll).map(p => p.name));
    const wanted = picks.filter(p => !p.isOfAll || !named.has(p.name));
    const seen = new Set();
    for(const p of wanted){
        if(seen.has(p.name)) throw new Error(`masterrecord: pick() — two columns are named '${p.name}'; name one: pick({ other_${p.name}: '${p.value ? p.value.lambda : `${p.alias} => ${p.alias}.${p.field}`}' }).`);
        seen.add(p.name);
    }
    return wanted;
}

/** Throws unless the column can be cut or measured as text. */
export function checkPart(part, def, field){
    if(part && (!TEXT_TYPES.has(def.type) || FieldTransformer.hasTransformer(def))){
        throw new Error(`masterrecord: pick() — .${part.kind === 'length' ? 'length' : 'slice()'} needs a text column; '${field}' is ${FieldTransformer.hasTransformer(def) ? 'changed when it is read' : def.type}.`);
    }
}

/** The SQL for one picked column; `sql` is the quoted column, `db` sqlite, mysql or postgres. */
export function pickSql(sql, part, db){
    if(!part) return sql;
    if(part.kind === 'length') return `${db === 'sqlite' ? 'LENGTH' : 'CHAR_LENGTH'}(${sql})`;
    return `SUBSTR(${sql}, ${part.start + 1}${part.length === null ? '' : `, ${part.length}`})`;
}

/** A value as the driver gave it -> number, boolean, or what the column's transformer makes of it. */
export function pickValue(value, part, def, entityName, field){
    if(value === null || value === undefined) return null;
    if(part) return part.kind === 'length' ? Number(value) : value;
    if(!def) return value;
    if(FieldTransformer.hasTransformer(def)) return FieldTransformer.fromDatabase(value, def, entityName, field);
    if(NUMERIC_TYPES.has(def.type)){
        if(typeof value === 'number') return value;
        const n = Number(value);
        // A bigint above 2^53 stays text: as a number it would be another one.
        return Number.isNaN(n) || (def.type === 'bigint' && !Number.isSafeInteger(n)) ? value : n;
    }
    if(def.type === 'boolean') return value === true || value === 1 || value === '1' || value === 't' || value === 'true';
    return value;
}

/** Every column of a table, as pick() would name it: [{ name, column, field, part }]. */
export function allColumns(entity){
    const out = [];
    for(const field of Object.keys(entity)){
        if(field.startsWith('_')) continue;
        const def = entity[field];
        if(!def || typeof def !== 'object' || def.lifecycle === true) continue;
        if(def.type === 'hasMany' || def.type === 'hasOne' || def.type === 'hasManyThrough') continue;
        const column = (def.relationshipType === 'belongsTo' && def.foreignKey) ? def.foreignKey : def.name;
        if(!column || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column)) continue;
        out.push({ name: column, column, field, part: null });
    }
    return out;
}

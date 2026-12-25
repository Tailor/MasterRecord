// The aggregates of aggregate(), of a table and of a join, the same on every engine:
//
//   { n: 'count', total: ['sum', 'o => o.amount'], people: ['countDistinct', 'o => o.user_id'],
//     worth: ['sum', 'o => o.pieces * o.price'], open: ['count', null, { when: 'o => o.closed_at == null' }] }
//
//   COUNT(*), SUM(col), COUNT(DISTINCT col), and conditional forms
//   SUM(CASE WHEN … THEN col END), COUNT(CASE WHEN … THEN 1 END).

import { placed } from './rowValue.js';
import { quoteName } from './aliasSql.js';
import { comparedValue } from '../Entity/storedValue.js';

const FN = { count: 'COUNT', countdistinct: 'COUNT', sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX' };
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HAVING = { '==': '=', '=': '=', '!=': '<>', '<>': '<>', '>': '>', '>=': '>=', '<': '<', '<=': '<=' };
const WHOLE_TYPES = new Set(['integer', 'int', 'bigint', 'boolean']);

/**
 * The aggregates as { alias, fn, distinct, value, def, when }.
 *
 * @param {object} spec
 * @param {object} read
 * @param {string[]} read.taken  the names of the grouped columns
 * @param {(lambda: string, method: string) => object} read.value  { value, def } of what is added up
 * @param {(when: any, method: string) => object} read.when  the condition of a `when`
 */
export function readAggregates(spec, { taken, value, when }){
    if(!spec || typeof spec !== 'object' || Array.isArray(spec) || !Object.keys(spec).length){
        throw new Error('masterrecord: aggregate({ alias: "count" | [fn, column] }) requires at least one aggregate.');
    }
    return Object.entries(spec).map(([alias, given]) => {
        if(!IDENT.test(alias)) throw new Error(`masterrecord: aggregate alias '${alias}' must be an identifier.`);
        if(taken.includes(alias)) throw new Error(`masterrecord: aggregate alias '${alias}' collides with a group column.`);
        if(typeof given !== 'string' && !Array.isArray(given)) throw new Error(`masterrecord: aggregate '${alias}' must be 'count' or [fn, column].`);
        const [name, column = null, extra = null] = [].concat(given);
        const fn = String(name).toLowerCase();
        const method = `aggregate '${alias}'`;
        if(!Object.hasOwn(FN, fn)) throw new Error(`masterrecord: unknown aggregate '${fn}' for '${alias}' (count, countDistinct, sum, avg, min, max).`);
        if(fn !== 'count' && !column) throw new Error(`masterrecord: ${method} — ${name} needs a column: ['${name}', 'x => x.user_id'].`);
        if(extra && Object.keys(extra).some(k => k !== 'when')) throw new Error(`masterrecord: ${method} — the third element takes { when: condition } only.`);
        return {
            alias,
            fn: FN[fn],
            distinct: fn === 'countdistinct',
            ...(column ? value(column, method) : { value: null, def: undefined }),
            when: extra && extra.when !== undefined ? when(extra.when, method) : null,
        };
    });
}

/** `having` and `orderBy` of aggregate(), checked. `names`: the grouped columns. */
export function readGroupOptions(opts, aggs, names, isPostgres){
    const having = Object.entries(opts.having || {}).map(([alias, condition]) => {
        const agg = aggs.find(a => a.alias === alias);
        if(!agg) throw new Error(`masterrecord: having refers to unknown aggregate '${alias}'.`);
        const [op, given] = Array.isArray(condition) ? condition : ['==', condition];
        if(!Object.hasOwn(HAVING, op)) throw new Error(`masterrecord: having operator '${op}' not supported (==, !=, >, >=, <, <=).`);
        // A count, sum or average is a number, whatever the value was given as; a minimum or maximum is what the column holds.
        const isNumber = (agg.fn !== 'MIN' && agg.fn !== 'MAX') || agg.def?.type === 'boolean';
        const value = !isNumber ? comparedValue(given, agg.def, isPostgres)
            : typeof given === 'boolean' || (typeof given === 'string' && given.trim() !== '' && Number.isFinite(Number(given))) ? Number(given) : given;
        return { agg, op: HAVING[op], value };
    });
    const orderBy = (opts.orderBy || []).map(o => {
        const [name, direction] = Array.isArray(o) ? o : [o, 'asc'];
        if(!aggs.some(a => a.alias === name) && !names.includes(name)) throw new Error(`masterrecord: orderBy '${name}' must be a group column or an aggregate alias.`);
        return { name, desc: String(direction).toLowerCase() === 'desc' };
    });
    return { having, orderBy };
}

/** One aggregate as SQL; `w` as in rowValue.js, its values go into `params`. */
function aggregateSql(a, w, params){
    const when = a.when && placed(a.when.sql(w), params, w.db);
    let target = a.value && placed(a.value.sql(w), params, w.db);
    // As the other databases hold it: PostgreSQL has no sum, average, minimum or maximum of booleans.
    if(target && a.fn !== 'COUNT' && w.db === 'postgres' && a.def?.type === 'boolean') target = `${target}::int`;
    const counted = when ? `CASE WHEN ${when} THEN ${target || '1'} END` : target || '*';
    return `${a.fn}(${a.distinct ? 'DISTINCT ' : ''}${counted})`;
}

/** What a grouped read has in its SELECT. `groups`: [{ sql, name }]. */
export function groupedSelect(groups, aggs, w, params){
    // COUNT is a bigint on PostgreSQL, which the driver gives as a text. A sum or an average is not cast: it can have a fraction.
    const cast = (a) => (a.fn === 'COUNT' && w.db === 'postgres' ? '::int' : '');
    return [
        ...groups.map(g => `${g.sql} AS ${quoteName(g.name, w.db)}`),
        ...aggs.map(a => `${aggregateSql(a, w, params)}${cast(a)} AS ${quoteName(a.alias, w.db)}`),
    ].join(', ');
}

function havingSql({ agg, op, value }, w, params){
    const left = aggregateSql(agg, w, params);
    params.push(value);
    if(w.db !== 'postgres') return `${left} ${op} ?`;
    const place = `$${params.length}`;
    const whole = agg.fn === 'COUNT' || WHOLE_TYPES.has(agg.def?.type);
    return `${left} ${op} ${whole ? w.engine._wideEnough(value, place) : place}`;
}

/** What follows its WHERE: GROUP BY, HAVING and ORDER BY; '' without groups. */
export function groupedTail(groups, { having, orderBy }, w, params){
    if(!groups.length){
        if(having.length || orderBy.length) throw new Error('masterrecord: having and orderBy of aggregate() are about groups: they need groupBy().');
        return '';
    }
    const by = ` GROUP BY ${groups.map(g => g.sql).join(', ')}`;
    const only = having.length ? ` HAVING ${having.map(h => havingSql(h, w, params)).join(' AND ')}` : '';
    const order = orderBy.length ? orderBy : groups.map(g => ({ name: g.name, desc: false }));
    return `${by}${only} ORDER BY ${order.map(o => `${quoteName(o.name, w.db)} ${o.desc ? 'DESC' : 'ASC'}`).join(', ')}`;
}

/** The columns of a grouped read that can hold a whole number above 2^53. `groups`: [{ name, def }]. */
export const groupedBigints = (groups, aggs) => [
    ...groups.filter(g => g.def?.type === 'bigint').map(g => g.name),
    ...aggs.filter(a => a.fn !== 'COUNT' && a.def?.type === 'bigint').map(a => a.alias),
];

const TEXT_TYPES = new Set(['string', 'text', 'mediumtext', 'longtext', 'time', 'date', 'datetime', 'timestamp', 'uuid']);

/**
 * An aggregate as the driver gave it -> a number, or text when it is none. The
 * smallest and the largest value of a column of text stay what is stored: '007'
 * is no 7. A text that is exactly a number, as milliseconds are, is given as one.
 */
export function aggregateValue(v, fn, def){
    if(v === null || v === undefined) return null;
    if(typeof v === 'number') return v;
    const n = Number(v);
    if(Number.isNaN(n)) return v;
    const exact = (fn === 'MIN' || fn === 'MAX') && def && (TEXT_TYPES.has(def.type) || def.type === 'bigint' || def.type === 'integer');
    return exact && String(n) !== String(v) ? v : n;
}

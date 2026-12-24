// One aggregate of groupBy().aggregate(), the same on every engine:
//   COUNT(*), SUM(col), COUNT(DISTINCT col), and conditional forms
//   SUM(CASE WHEN a = ? AND b IN (?, ?) THEN col END), COUNT(CASE WHEN … THEN 1 END).

/** The comparisons of a `when`, by the words of an index condition. */
export const COMPARED = { equals: '=', notEquals: '<>', greaterThan: '>', atLeast: '>=', lessThan: '<', atMost: '<=' };

/**
 * @param {{fn:string, column:string|null, distinct?:boolean, when?:Array<{column:string, value?:any, tests?:Array<{word:string, value:any}>}>}} a
 * @param {(c: string) => string} col     a column, qualified and quoted
 * @param {(v: any, c: string) => string} place  adds a parameter that column c is compared with, returns its placeholder
 * @param {(c: string) => string} [of]    the column that is aggregated, when it needs a cast
 */
export function aggregateSql(a, col, place, of = col){
    const distinct = a.distinct ? 'DISTINCT ' : '';
    const target = a.column ? (a.fn === 'COUNT' ? col : of)(a.column) : null;
    if(!a.when || !a.when.length) return `${a.fn}(${distinct}${target || '*'})`;
    const cond = a.when.map(w => {
        if(w.tests) return w.tests.map(t => (t.word === 'isNull' ? `${col(w.column)} IS ${t.value ? '' : 'NOT '}NULL` : `${col(w.column)} ${COMPARED[t.word]} ${place(t.value, w.column)}`)).join(' AND ');
        if(w.value === null) return `${col(w.column)} IS NULL`;
        if(Array.isArray(w.value)) return `${col(w.column)} IN (${w.value.map(v => place(v, w.column)).join(', ')})`;
        return `${col(w.column)} = ${place(w.value, w.column)}`;
    }).join(' AND ');
    return `${a.fn}(${distinct}CASE WHEN ${cond} THEN ${target || '1'} END)`;
}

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

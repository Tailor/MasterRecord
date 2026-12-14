// One aggregate of groupBy().aggregate(), the same on every engine:
//   COUNT(*), SUM(col), COUNT(DISTINCT col), and conditional forms
//   SUM(CASE WHEN a = ? AND b IN (?, ?) THEN col END), COUNT(CASE WHEN … THEN 1 END).

/**
 * @param {{fn:string, column:string|null, distinct?:boolean, when?:Array<{column:string, value:any}>}} a
 * @param {(c: string) => string} col     a column, qualified and quoted
 * @param {(v: any) => string} place      adds a parameter, returns its placeholder
 */
export function aggregateSql(a, col, place){
    const distinct = a.distinct ? 'DISTINCT ' : '';
    const target = a.column ? col(a.column) : null;
    if(!a.when || !a.when.length) return `${a.fn}(${distinct}${target || '*'})`;
    const cond = a.when.map(w => {
        if(w.value === null) return `${col(w.column)} IS NULL`;
        if(Array.isArray(w.value)) return `${col(w.column)} IN (${w.value.map(place).join(', ')})`;
        return `${col(w.column)} = ${place(w.value)}`;
    }).join(' AND ');
    return `${a.fn}(${distinct}CASE WHEN ${cond} THEN ${target || '1'} END)`;
}

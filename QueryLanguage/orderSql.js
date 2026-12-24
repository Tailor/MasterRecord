// One sort key of an ORDER BY, the same on every engine (1.62.0).
//
// The engines do not agree on where a row without a value goes: SQLite and MySQL take NULL for the
// smallest value, PostgreSQL for the largest. `{ nulls: 'first' }` or `{ nulls: 'last' }` says it.

/** The place that { nulls } names, or undefined when the engine decides. */
export function nullsOf(options, method) {
    if (options === undefined) return undefined;
    if (!options || typeof options !== 'object' || Object.keys(options).some(key => key !== 'nulls') || !['first', 'last'].includes(options.nulls)) {
        throw new Error(`masterrecord: ${method}() takes { nulls: 'first' } or { nulls: 'last' } after the column, got ${JSON.stringify(options)}.`);
    }
    return options.nulls;
}

/** The other end, for a sort that is turned round. */
export const otherEnd = (nulls) => nulls && (nulls === 'first' ? 'last' : 'first');

/** A sort key as SQL; `column` is qualified and quoted. */
export function orderTerm(column, desc, nulls, dialect) {
    const key = `${column} ${desc ? 'DESC' : 'ASC'}`;
    if (!nulls) return key;
    if (dialect !== 'mysql') return `${key} NULLS ${nulls.toUpperCase()}`;
    // MySQL has no such words. Its own order needs none, and can use an index.
    return (nulls === 'first') === !desc ? key : `${column} IS NULL ${nulls === 'first' ? 'DESC' : 'ASC'}, ${key}`;
}

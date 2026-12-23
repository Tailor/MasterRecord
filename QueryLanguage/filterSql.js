// The whole WHERE of a query: where(), and() and search().
//
// Everything that reads, counts, changes or deletes "the rows of this query"
// writes its WHERE here, so that none of them can leave a part out. search() was
// left out of count(), the aggregates, executeUpdate(), executeDelete() and
// joins until 1.52.0: they took every row that where() left.

/**
 * @param {object} engine  the database's engine
 * @param {object} query   the query script
 * @param {object} entity  the entity definition
 * @param {Array}  params  the values bound so far; the search term is added at its end
 * @param {boolean} [joined]  SQLite: the FTS table is already joined, for its rank
 * @returns {string} `WHERE ...`, or '' when nothing narrows the query
 */
export function filterSql(engine, query, entity, params, joined = false){
    const own = `${engine.buildWhere(query, entity)} ${engine.buildAnd(query, entity)}`.trim();
    if(!query.search) return own;
    const found = engine.searchCondition(query, entity, params, joined);
    return own ? `${own} AND ${found}` : `WHERE ${found}`;
}

/** The query's own values, as a new list: what is added for one run must not stay for the next. */
export function ownParams(query){
    return query.parameters ? [...query.parameters.getParams()] : [];
}

/** Whether the rows carry a rank: a search's do, but not a subquery's, which has one column. */
export function isRanked(query){
    return Boolean(query.search) && query.search.ranked !== false;
}

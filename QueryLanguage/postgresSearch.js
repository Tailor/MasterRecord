// Which columns a full-text search looks in, on PostgreSQL.
//
// createFullTextIndex keeps one tsvector in each row for all columns of the index. Since 1.56.0 every word in it has
// the label of its column: A, B and C for the first three, and D, which PostgreSQL gives a word without a label, for
// the others. A search in some of the columns asks for words with their labels and is as quick as one in all of them.
//
// Which column has which label is written in the trigger function that fills the tsvector. The query reads it there
// each time, once per query: an index from before 1.56.0 has no labels, and a migration can rebuild it while a process
// is running. Where the labels cannot tell (an older index, a row written before the rebuild, a fourth column), the
// rows found through the index are checked against the text of the columns: right too, only slower.

const LABELS = 'ABC';

const triggerName = (table) => `${table.toLowerCase()}_tsv_trigger`;
const literal = (text) => `'${String(text).replace(/'/g, "''")}'`;

/** The tsvector of a row, for the backfill (row: '') and the trigger function (row: 'NEW.'). labelsOf() reads the latter. */
function vectorOf(columns, config, row = ''){
    return columns.map((column, i) => {
        const words = `to_tsvector('${config}', coalesce(${row}"${column}", ''))`;
        return LABELS[i] ? `setweight(${words}, '${LABELS[i]}')` : words;
    }).join(' || ');
}

/** The config an index was made with, from its trigger function: rows of { config }. */
const CONFIG_OF = `SELECT substring(p.prosrc from 'to_tsvector[(]''([^'']+)''') AS config
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE t.tgrelid = $1::regclass AND t.tgname = $2::name`;

/**
 * The labels of `columns` as text: 'ABCD' when they are all columns of the index, '' when there are none to go by. A
 * column that the index does not have is an error (see tools.searchError): its words would be missed silently.
 */
function labelsOf(table, columns){
    const chosen = `ARRAY[${columns.map(literal).join(', ')}]`;
    return `(SELECT CASE WHEN count(*) = 0 THEN ''`
        + ` WHEN count(*) FILTER (WHERE c[1] = ANY(${chosen})) < ${columns.length} THEN ('masterrecord search outside the index: ' || string_agg(c[1], ', '))::int::text`
        + ` WHEN bool_and(c[1] = ANY(${chosen})) THEN 'ABCD'`
        + ` ELSE coalesce(string_agg(c[2], '') FILTER (WHERE c[1] = ANY(${chosen})), '') END`
        + ` FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid, regexp_matches(p.prosrc, 'coalesce[(]NEW[.]"([^"]+)", ''''[)](?:[)], ''([ABC])'')?', 'g') c`
        + ` WHERE t.tgrelid = ${literal(`"${table}"`)}::regclass AND t.tgname = ${literal(triggerName(table))}::name)`;
}

/**
 * The SQL of a search: its condition and its rank.
 *
 * @param {object} search   { columns, prefix, config } of the query script
 * @param {string} table    the table's name
 * @param {string} alias    its name in the query
 * @param {number} n        the place of the search term among the values
 */
function searchSql(search, table, alias, n){
    // A stemming config would shorten the beginning somebody typed as well.
    const name = search.config || (search.prefix ? 'simple' : null);
    const config = name ? `'${name}'::regconfig, ` : '';
    const term = `$${n}`;
    const vector = `${alias}."__tsv"`;
    const query = `${search.prefix ? 'to_tsquery' : 'plainto_tsquery'}(${config}${term})`;
    const labels = labelsOf(table, search.columns);
    const text = `to_tsvector(${config}${search.columns.map(c => `coalesce(${alias}."${c}", '')`).join(` || ' ' || `)})`;
    // The same words, each only where it has one of the labels: sec:*A & rev:*A, or 'secur':A & 'review':A.
    // In a SELECT of its own it is worked out once, not for every row.
    const labelled = (more) => (search.prefix
        ? `(SELECT to_tsquery(${config}replace(${term}, ':*', ':*' || ${labels} || '${more}')))`
        : `(SELECT rtrim(replace(${query}::text || ' &', ''' &', ''':' || ${labels} || '${more} &'), ' &')::tsquery)`);
    // Words of the other columns do not count, and those that do count the same in every column, as without labels.
    const weights = `(SELECT array_agg(CASE WHEN strpos(l, w) > 0 THEN 0.1 ELSE 0 END ORDER BY w DESC)::real[]`
        + ` FROM unnest(ARRAY['A', 'B', 'C', 'D']) w, (SELECT ${labels}) s(l))`;
    return {
        // The first part is what the index answers.
        condition: `${vector} @@ ${query} AND CASE ${labels} WHEN 'ABCD' THEN true WHEN '' THEN ${text} @@ ${query}`
            + ` ELSE ${vector} @@ ${labelled('')} OR (${vector} @@ ${labelled('D')} AND ${text} @@ ${query}) END`,
        rank: `CASE WHEN ${labels} = 'ABCD' OR (length(${labels}) = ${search.columns.length} AND ${vector} @@ ${labelled('')})`
            + ` THEN ts_rank(${weights}, ${vector}, ${query}) ELSE ts_rank(${text}, ${query}) END`,
    };
}

export { triggerName, vectorOf, CONFIG_OF, searchSql };

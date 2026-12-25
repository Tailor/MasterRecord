// The name of a table in the SQL of a query: the parameter of the lambda.
//
// `user => user.name == $$` names the table `user`, which is a word of its own on
// PostgreSQL, and `order`, `group` or `row` are words on others. Such a name gets
// a _ behind it, on every database, so that a lambda works on all of them.

const WORDS = new Set(`
    accessible add all alter analyse analyze and any array as asc asensitive asymmetric authorization autoincrement before between bigint binary
    blob both by call cascade cast change char character check collate collation column commit concurrently condition constraint convert create
    cross cube cursor database databases dec decimal declare deferrable delayed desc describe deterministic distinct distinctrow div double drop
    dual each elseif empty enclosed end escape escaped except exists exit explain fetch float float4 float8 force foreign freeze from full
    fulltext generated get grant group grouping groups having ignore ilike index infile initially inner inout insensitive insert int int1 int2
    int3 int4 int8 integer intersect interval into is isnull iterate join key keys kill lag lateral lead leading leave left like limit linear
    lines load localtime localtimestamp lock long longblob longtext loop match maxvalue mediumblob mediumint mediumtext middleint mod modifies
    natural not nothing notnull ntile numeric of offset on only optimize option optionally or order out outer outfile over overlaps partition
    placing precision primary procedure purge qualify raise range rank read reads real recursive references regexp release rename repeat replace
    require resignal restrict returning revoke right rlike row rows schema schemas select sensitive separator set show signal similar smallint
    some spatial specific sql sqlexception sqlstate sqlwarning ssl starting stored symmetric system table tablesample terminated then tinyblob
    tinyint tinytext to trailing transaction trigger undo union unique unlock unsigned update usage use user using values varbinary varchar
    varcharacter variadic varying verbose virtual when where window write xor zerofill
`.trim().split(/\s+/));

/** `name` as it can stand in SQL without quotes. */
export function aliasSql(name){
    return WORDS.has(String(name).toLowerCase()) ? `${name}_` : name;
}

/** The name of a table or a column in the quotes of the database. */
export function quoteName(name, db){
    if(db === 'postgres') return `"${String(name).replace(/"/g, '""')}"`;
    if(db === 'mysql') return `\`${String(name).replace(/`/g, '``')}\``;
    return `[${String(name).replace(/]/g, ']]')}]`;
}

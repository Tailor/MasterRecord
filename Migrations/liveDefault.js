import { plainText } from './ddlClauses.js';

/** What stands in the SQL of a default: 'it''s'::text is it's, and (uuid()) is uuid(). */
function valueIn(sql, engine) {
    let text = String(sql).trim();
    // MySQL lists the default of a TEXT or JSON column as an expression, in which each quote and backslash has one more before it.
    if (engine === 'mysql' && /^_\w+\\'/.test(text)) text = text.replace(/^_\w+/, '').replace(/\\(.)/gs, '$1');
    for (let before; before !== text;) {
        before = text;
        text = text.replace(/::[a-z][\w ]*(\(\d+(,\s*\d+)?\))?(\[\])?$/i, '').replace(/^\(((?:[^()]|\([^()]*\))*)\)$/s, '$1').trim();
    }
    const quoted = /^'(.*)'$/s.exec(text);
    if (!quoted) return text;
    return engine === 'mysql' ? quoted[1].replace(/''|\\(.)/gs, (_all, letter) => letter ?? "'") : quoted[1].replace(/''/g, "'");
}

const expression = (sql, engine) => valueIn(sql, engine).replace(/\s+/g, '').replace(/^now\(\)$/i, 'CURRENT_TIMESTAMP').toUpperCase();

/**
 * Has a column that is there the default of its class? `live`: how getTableInfo() lists it. An expression that the
 * server wrote in words of its own counts as another one: then it is set again, which changes nothing.
 */
export function hasDefaultOf(live, column, engine) {
    const now = live.dflt_value === undefined || /^null$/i.test(live.dflt_value ?? '') ? null : live.dflt_value;
    if ((column.default ?? null) === null) {
        if (!column.defaultSql) return now === null || /^nextval\(/i.test(now);
        return now !== null && expression(now, engine) === expression(column.defaultSql, engine);
    }
    if (now === null) return false;
    const is = valueIn(now, engine);
    if (column.type === 'boolean') return /^(1|true)$/i.test(is) === [true, 1, '1', 'true'].includes(column.default);
    if (['integer', 'bigint', 'float', 'decimal'].includes(column.type)) return Number(is) === Number(column.default);
    return [String(now), is].includes(plainText(column.default));
}

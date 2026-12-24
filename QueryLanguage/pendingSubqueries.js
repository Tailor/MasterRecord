// Subqueries written before PostgreSQL is connected.
//
// where() reads its values at once, but on PostgreSQL the engine that writes a
// subquery's SQL exists only after the first connection. A subquery given in
// the first query of a process is kept here and written when the query is asked
// (each ending does it on its own copy). Its parameters go after the ones already
// there, which PostgreSQL allows because they are numbered. The list is under
// a symbol, so JSON.stringify(script), used for cache keys, does not see it.

import { onOneLine, outsideTexts } from './literalSql.js';

const PENDING = Symbol('masterrecord.pendingSubqueries');

/** Keep `sub` ({ script, entity, context }) for `token` of `script`. */
export function keepSubquery(script, token, sub){
    (script[PENDING] ||= []).push({ token, ...sub });
}

/** Give `script`, a copy of another, a list of its own: writing the subqueries of one leaves the other's to write. */
export function ownPending(script){
    if(script[PENDING]) script[PENDING] = [...script[PENDING]];
    return script;
}

/** Write the SQL of every subquery kept for `script`, inner ones first. */
export function writeSubqueries(script, engine){
    const list = script && script[PENDING];
    if(!list || !list.length) return;
    for(const { token, script: inner, entity, context } of list.splice(0)){
        writeSubqueries(inner, engine);
        const { query, params } = engine.buildQuery(inner, entity, context);
        script.subqueries[token] = moveParameters(query, params, script.parameters);
    }
}

/** A PostgreSQL subquery as one line, its $n renumbered to the places its values get in `parameters`. */
export function moveParameters(query, params, parameters){
    const places = params.map(v => parameters.addParam(v, 'postgres'));
    return outsideTexts(onOneLine(query), (part) => part.replace(/\$(\d+)\b/g, (m, n) => (places[Number(n) - 1] !== undefined ? places[Number(n) - 1] : m)));
}

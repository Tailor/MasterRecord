// Subqueries written before PostgreSQL is connected.
//
// where() reads its values at once, but on PostgreSQL the engine that writes a
// subquery's SQL exists only after the first connection. A subquery given in
// the first query of a process is kept here and written when the context is
// ready (context._ensureReady). Its parameters go after the ones already
// there, which PostgreSQL allows because they are numbered. The list is under
// a symbol, so JSON.stringify(script), used for cache keys, does not see it.

const PENDING = Symbol('masterrecord.pendingSubqueries');

/** Keep `sub` ({ script, entity, context }) for `token` of `script`. */
export function keepSubquery(script, token, sub){
    (script[PENDING] ||= []).push({ token, ...sub });
}

/** Write the SQL of every subquery kept for `script`, inner ones first. */
export function writeSubqueries(script, engine){
    const list = script && script[PENDING];
    if(!list || !list.length) return;
    for(const { token, script: inner, entity, context } of list.splice(0)){
        writeSubqueries(inner, engine);
        script.subqueries[token] = moveParameters(engine.buildQuery(inner, entity, context).query, inner, script.parameters);
    }
}

/** A PostgreSQL subquery as one line, its $n renumbered to the places its values get in `parameters`. */
export function moveParameters(query, inner, parameters){
    const places = (inner.parameters ? inner.parameters.getParams() : []).map(v => parameters.addParam(v, 'postgres'));
    return String(query).replace(/\s+/g, ' ').trim()
        .replace(/\$(\d+)\b/g, (m, n) => (places[Number(n) - 1] !== undefined ? places[Number(n) - 1] : m));
}

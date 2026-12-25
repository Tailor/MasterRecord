// version 0.0.9

import tools from '../Tools.js';
import QueryParameters from './queryParameters.js';
import { parseArithmetic, columnsIn } from './arithSql.js';
import { spellOperators, collapseSpaces, readConditions } from './conditionTree.js';
import { ownPending } from './pendingSubqueries.js';
import { assertLiteral, splitValues } from './literalSql.js';
import { takeQuoted, putQuotedBack, quotedValue } from './lambdaText.js';

// Escape special regex characters so user-supplied names can be safely
// interpolated into RegExp constructors (prevents "Unmatched ')'" etc.)
function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Is there a take() on this script? take(0) is one: it reads no rows. */
export const hasTake = (script) => script.take !== null && script.take !== undefined && script.take !== false;

/** A script with nothing asked for yet. */
const emptyScript = () => ({
    select : false,
    where: false,
    and : [],
    raw: false,
    entity : "",
    entityMap : [],
    take : null,   // null: no limit; 0: no rows
    skip: 0,
    orderBy : false,
    orderByDesc : false,
    orderNulls : undefined,   // 'first' or 'last': where the first sort key has its rows without a value
    // Full-text search config: { columns: [...], query: '...' } when set.
    // Engine-specific buildQuery() turns this into FTS5 MATCH, tsvector @@,
    // or MATCH AGAINST and adds a __rank column.
    search : false,
    parentName : "",
    // Subqueries used as .any() values: { __mrsub0__: 'SELECT ...' }.
    // The engines put each in place of its token in an IN list.
    subqueries : {},
    lock : null,
    parameters: null   // the QueryParameters of this script
});

/**
 * A script of its own with the same content. Its lists are new; what is in them is shared, because a clause that is
 * read never changes (an added condition makes a new `where`, see buildScript).
 */
const copyOf = (script) => ownPending({
    ...script,
    and: [...script.and],
    entityMap: script.entityMap.map((entry) => ({ ...entry })),
    subqueries: { ...script.subqueries },
    thenBy: script.thenBy && [...script.thenBy],
});

class queryScript{

    /** @param {queryScript} [from] start with the content of this one */
    constructor(from = null){
        this.parameters = from ? from.parameters.copy() : new QueryParameters();
        this.script = from ? copyOf(from.script) : emptyScript();
        this.script.parameters = this.parameters;
    }

    getScript(){
        return this.script;
    }

    raw(query){
        this.script.raw = query;
        return this.script;
    }

    orderBy(text, entityName){
        this.buildScript(text, "orderBy", this.script, entityName);
        return this.script;
    }

    orderByDesc(text, entityName){
        this.buildScript(text, "orderByDesc", this.script, entityName);
        return this.script;
    }

    and(text, entityName){
        this.buildScript(text, "and", this.script, entityName);
        return this.script;
    }

    where(text, entityName){
        this.buildScript(text, "where", this.script, entityName);
        return this.script;
    }

    /** A condition that is a subquery of its own, EXISTS (token); `negate`: NOT EXISTS. */
    exists(token, negate, entityName){
        const { entity } = this.script.entityMap.find(m => m.name === entityName);
        const condition = { entity, [entityName]: { query: { inside: '', entity, expressions: [{ field: '', func: 'EXISTS', arg: token, negate }] } } };
        this.script.parentName = entityName;
        // The first condition is the where(), as in __addCondition().
        if(this.script.where) this.script.and.push(condition);
        else this.script.where = condition;
        return this.script;
    }

    // this gets called when you skip a where clause
    /** Name the table of a query no lambda has named yet: every later lambda is written with that name. */
    skipClause(entityName, alias = "ran"){
        this.script.entityMap.push({
            name: entityName,
            entity : alias
        });
        this.script.parentName = entityName;
        return this.script;
    }

    select(text, entityName){
        this.buildScript(text, "select", this.script, entityName);
        return this.script;
    }

    count(text, entityName){
        this.buildScript(text, "count", this.script, entityName);
        return this.script;
    }

    buildScript(lambda, type, obj, entityName){
        const { text, quoted } = takeQuoted(lambda);
        this.quoted = quoted;
        try { return this.readScript(text, type, obj, entityName); }
        catch(error){ error.message = putQuotedBack(error.message, quoted); throw error; }
    }

    /** `text` is the lambda with a mark for each quoted text (see lambdaText.js). */
    readScript(text, type, obj, entityName){

        const cachedExpr = {}; // this function will just get the high level

        /// first we find all the groups in the query string
        const querySections = this.getFunctionsInQuery(text);

        // remove spaces from query and get the Entity
        cachedExpr.entity = this.getEntity(text);
        

        if(!this.isMapped(entityName, obj.entityMap)){

            obj.entityMap.push({
                name: entityName,
                entity : cachedExpr.entity
            });
        }

        // attach the entity name to the main Object
        obj.entity = cachedExpr.entity

        cachedExpr[entityName] = this.splitGroupsByLogicalOperators(querySections.query);
        
        // lets break the string into a list of functions
        this.buildFields(text, cachedExpr);

        this.describeExpressionParts(cachedExpr[entityName], type === "where" || type === "and");
        this.describeExpressionPartsFunctions(cachedExpr[entityName], querySections.functions);
        if(type === "and"){
            obj[type].push(cachedExpr);
        }
        else if(type === "where"){
            // If where already exists, merge new expressions into existing where so multiple
            // chained where(...) calls combine into a single WHERE clause (joined by AND).
            // The existing one is left as it is: the query this one was made from still has it.
            if(obj.where && obj.where[entityName] && cachedExpr[entityName]){
                const existingQuery = obj.where[entityName].query || {};
                const incomingQuery = cachedExpr[entityName].query || {};
                const existingExprs = existingQuery.expressions || [];
                const incomingExprs = (incomingQuery.expressions || []).map(e => ({...e}));

                // Group ids are counted per call: move the incoming ones past the existing ones.
                let maxGroup = 0;
                for(const e of existingExprs){
                    for(const g of e.path || []){ if(g.id > maxGroup){ maxGroup = g.id; } }
                }
                for(const e of incomingExprs){
                    if(e.path){ e.path = e.path.map(g => ({ ...g, id: g.id + maxGroup })); }
                }

                const query = { ...existingQuery, expressions: existingExprs.concat(incomingExprs) };

                // Merge selectFields for completeness (not strictly required for WHERE)
                const existingFields = existingQuery.selectFields || [];
                const incomingFields = incomingQuery.selectFields || [];
                const mergedFields = existingFields.concat(incomingFields.filter(f => existingFields.indexOf(f) === -1));
                if(mergedFields.length > 0){ query.selectFields = mergedFields; }

                obj.where = { ...obj.where, [entityName]: { ...obj.where[entityName], query } };
            }
            else{
                obj[type] = cachedExpr;
            }
        }
        else{
            obj[type] = cachedExpr;
        }

        obj.parentName = entityName;
        return cachedExpr;
    }

   

    // look and grab all fields
    buildFields(text, desc){
        // Accept both `p => body` and `(p) => body` (and `(p, ...) => body`).
        // JS Function.prototype.toString() preserves the parenthesized form
        // for arrow functions, so when users pass a real lambda we receive
        // `(p) => p.name == ...` — the previous regex only matched bare
        // identifiers and silently mis-parsed parens as the entity name,
        // producing SQL like `SELECT (.id, (.name FROM Plugin AS (`.
        const match = text.match(/^\s*(?:\(\s*([\w\d$_]+)[^)]*\)|([\w\d$_]+))\s*=>((?:\{\sreturn\s)?[\s\S]*(?:\})?)/);
        if(match){
            const entity = match[1] || match[2];
            const exprStr = match[3];
            const fields = [];

            exprStr.replace(new RegExp(entity + "\\.([\\w_]+)", "g"), function (_, field) {
                if (!fields.includes(field)) fields.push(field);
            });

            desc.expr = exprStr.trim();
            desc.selectFields = fields;
            return desc;
        }
        else{
            return null;

        }
    }

    MATCH_ENTITY_REGEXP(entityName) {
      return new RegExp("(^|[^\\w\\d])" + escapeRegExp(entityName) + "[ \\.\\)]");
    }

    OPERATORS_REGEX(entityName){
        // Prefer longest operators first to avoid partially matching '>' in '>=' and leaving '=' in the argument
        return  new RegExp("(?:^|[^\\w\\d])" + escapeRegExp(entityName)
        + "\\.((?:\\.?[\\w\\d_\\$]+)+)(?:\\((.*?)\\))?(?:\\s*((?:===)|(?:!==)|(?:<=)|(?:>=)|(?:==)|(?:!=)|(?:in)|>|<|(?:=))\\s*(.*))?", "s")
    }


    splitGroupsByLogicalOperators(text) {
        const parts = {};
        const part = {query : text, name : "query"}

        //tmp = this.splitByLogicalOperators(part.query, entityRegExp)
        const tmp = this.extractInside(part.query, part.name);
        if(tmp){
            part.inside = tmp;
            parts[part.name] = part;
        }
        else{
            part.inside = part.query;
            parts[part.name] = part;
        }
        // Normalize logical operators and add spacing so we can safely split by tokens
        part.inside = spellOperators(part.inside);
        part.query = spellOperators(part.query);

        return parts;
    }


    // find all functions from querySections
    getFunctionsInQuery(text) {
        // Each `.name(...)` call, read with balanced parentheses (and quotes),
        // so `x.k.like(?) || x.k.like(?))` gives each call its own `?` and a
        // long first call (many values, a subquery token) cannot hide the next.
        const items = [];
        const re = /\.([A-Za-z]+)\(/g;
        let m;
        while ((m = re.exec(text)) !== null) {
            const fName = m[1];
            const open = m.index + m[0].length - 1;
            let depth = 0, quote = null, close = -1;
            for (let i = open; i < text.length; i++) {
                const ch = text[i];
                if (quote) {
                    if (ch === '\\') { i++; continue; }
                    if (ch === quote) quote = null;
                    continue;
                }
                if (ch === "'" || ch === '"') { quote = ch; continue; }
                if (ch === '(') depth++;
                else if (ch === ')') { depth--; if (depth === 0) { close = i; break; } }
            }
            if (close < 0) break;
            const query = text.slice(open + 1, close);
            if (fName === 'toLowerCase' && !query.trim()) {       // a value, which arithSql.js reads
                re.lastIndex = close + 1;
                continue;
            }
            const column = /[\w$]+$/.exec(text.slice(0, m.index));
            if (!column && this.isFunction(fName)) {
                throw new Error(`masterrecord: cannot read '${text.slice(0, m.index).split(/&&|\|\||=>/).pop().trim()}.${fName}(…)'. .${fName}() goes on a column: write the condition for each column, joined with ||.`);
            }
            items.push({ name: fName, query: query, inside: query, parentFeild: column ? column[0] : "", input: text });
            // keep the dot: `x.k.func`
            text = text.slice(0, m.index + 1) + 'func' + text.slice(close + 1);
            re.lastIndex = m.index + 1 + 'func'.length;
        }
        return {
            functions: items,
            query : text
        };
    }

    findExpression(fieldName, expression){
        // The calls (.any, .like) were taken out of the text in the order written
        // and left a marked condition each: the first one still unclaimed is this call's.
        // By mark, not by column: in `!r.team || r.team.any($$)` the first
        // condition on team is no call.
        for (const e of expression) {
           if(e.call && !e.isFunction && e.field === fieldName) return e;
        }
        return expression.find(e => e.field === fieldName && !e.isFunction) || expression.find(e => e.field === fieldName);
    }

    describeExpressionPartsFunctions(cachedExpr, functions){
        cachedExpr.functions = [];
        if(functions.length > 0){
            for (const item in functions) {

                const part = functions[item];
                const partQuery = part.inside;
                // get entity of inside function
                const entity =  this.getEntity(partQuery);
                
                part.entity = entity;

                // is the function name white listed
                if(this.isFunction(part.name)){
                    // will search multiple values in a field
                    if(part.name === "any"){
                        // var members = data.memberContext.Member.where(r => r.first_name.any($$), "Rich, james, Oliver" ).toList();
                        var expre = this.findExpression(part.parentFeild, cachedExpr.query.expressions)
                        // `!r.status.any($$)` is NOT IN (the parser marks the
                        // negated bare field with negate before .any() is applied).
                        if (String(part.query).trim() === '__mrempty__') {
                            // .any([]) matches no row; !x.any([]) matches every row.
                            const all = expre.negate === true;
                            delete expre.negate;
                            expre.func = 'arith';
                            expre.arith = { op: '==', left: [{ number: '1' }], right: [{ number: all ? '1' : '0' }] };
                            expre.arg = undefined;
                            expre.isFunction = true;
                        } else {
                        const values = splitValues(part.query);
                        for (const value of values) assertLiteral(value, `${part.parentFeild}.any(${part.query})`);
                        expre.func = expre.negate === true ? "NOT IN" : "IN";
                        delete expre.negate;
                        expre.arg = `(${part.query})`;
                        // Each value: SQL as it is (a placeholder, a number, a subquery), or { text } for one that stood in quotes.
                        expre.values = values.map((value) => { const text = quotedValue(value, this.quoted); return text === undefined ? value.trim() : { text }; });
                        expre.isFunction = true;
                        }
                    }

                    if(part.name === "like" || part.name === "ilike"){
                        // r.first_name.like($$) / .ilike($$) (case-insensitive); !r.x.like($$) is NOT LIKE.
                        assertLiteral(part.query, `${part.parentFeild}.${part.name}(${part.query})`);
                        var expre = this.findExpression(part.parentFeild, cachedExpr.query.expressions)
                        expre.func = (expre.negate === true ? "not " : "") + part.name;
                        delete expre.negate;
                        const text = quotedValue(part.query, this.quoted);
                        expre.arg = text ?? part.query;
                        if(text !== undefined) expre.quoted = true;
                        expre.isFunction = true;
                    }

                }
                else{
                    throw new Error(`masterrecord: cannot read '${part.parentFeild}.${part.name}(${part.query})'. `
                        + 'A lambda is read as text and never run as JavaScript: only .like(), .ilike(), .any() and .toLowerCase() can be called in it.');
                }
            }
        }
        
    }

    /**
     * The conditions of a where()/and(), each with the groups it stands in (see
     * conditionTree.js). `isCondition` is false for select/include/orderBy, whose
     * lambda names columns: there a part that is no condition is passed over. In a
     * condition it throws, for leaving it out would match more rows than written.
     */
    describeExpressionParts(parts, isCondition = false) {
        if(!parts.query) return parts;
        const part = { inside: parts.query.query, expressions: [] };
        const entity = this.getEntity(part.inside);
        const exprPartRegExp = this.OPERATORS_REGEX(entity);
        // Drop the lambda head (`r =>` or `(r) =>`).
        const normalized = collapseSpaces(part.inside).replace(/^(?:\([^)]*\)|[\w$]+)\s*=>\s*/, '');
        for(const { text: segment, negate, path } of readConditions(normalized, part.inside)){
            const exprObj = this.describeCondition(segment, negate, entity, exprPartRegExp, isCondition);
            if(!exprObj){
                if(isCondition) throw new Error(`masterrecord: cannot read the condition '${segment}' in '${part.inside.trim()}'. It must name a column of '${entity}'.`);
                continue;
            }
            if(path.length){ exprObj.path = path; }
            part.entity = entity;
            part.expressions.push(exprObj);
            parts.query = part;
        }
        return parts;
    }

    /** One condition (no && or ||, its `!` already taken off into `negate`), or null when it is none. */
    describeCondition(segment, negate, entity, exprPartRegExp, isCondition = false) {
        // `r => true` is every row, `r => false` is none.
        if(segment === 'true' || segment === 'false'){
            const all = (segment === 'true') !== negate;
            return { field: 'id', func: 'arith', arg: undefined, arith: { op: '==', left: [{ number: '1' }], right: [{ number: all ? '1' : '0' }] } };
        }
        // Arithmetic (`b.used + b.held + $$ <= b.limit`) or a value on the
        // left (`$$ > b.used`). Throws for a condition it cannot read,
        // which the pattern below would otherwise cut short silently.
        const arith = parseArithmetic(segment, entity, this.quoted);
        if(arith){
            if(negate) arith.negate = true;
            const col = columnsIn(arith.left.concat(arith.right))[0];
            return { field: col ? col.column : 'id', func: 'arith', arg: undefined, arith };
        }
        const match = segment.match(exprPartRegExp);
        if(!match) return null;
        const fields = match[1].split(".");
        let func = (match[2] ? fields[fields.length - 1] : (match[3] || "exists"));
        if(func === "==" || func === "==="){ func = "="; }
        else if(func === "!=="){ func = "!="; }
        let arg = match[2] || match[4];
        // `r.used < r.limit`: the right side is another column of the same row.
        let argColumn = null;
        if(!match[2] && typeof arg === 'string'){
            const cm = arg.trim().match(new RegExp('^' + escapeRegExp(entity) + '\\.([A-Za-z_][A-Za-z0-9_]*)$'));
            if(cm) argColumn = cm[1];
            else if(isCondition) assertLiteral(arg, segment);
        }
        let quoted = false;
        if(arg === "true" || arg === "false"){
            arg = arg === "true";
        }
        else if(quotedValue(arg, this.quoted) !== undefined){
            arg = quotedValue(arg, this.quoted);
            quoted = true;
        }
        const exprObj = { field: fields[0], func: func.toLowerCase(), arg };
        // 'null' and '?' in quotes are texts: without this the engine reads them as no value and as a placeholder.
        if(quoted){ exprObj.quoted = true; }
        if(argColumn){ exprObj.argColumn = argColumn; }
        // getFunctionsInQuery() wrote a call such as r.team.any(…) as r.team.func.
        if(fields.length > 1 && fields[fields.length - 1] === 'func'){ exprObj.call = true; }
        if(negate){
            // `!r.x` is IS NULL, and the .any()/.like() applied to it later turns into NOT IN / NOT LIKE.
            // `!(r.x == 1)` is NOT (…).
            if(exprObj.func === 'exists' && exprObj.arg === undefined) exprObj.negate = true;
            else exprObj.not = true;
        }
        return exprObj;
    }

    getEntity(str){
        // Prefer parsing the lambda parameter. Accept both bare-arg and
        // parenthesized-arg forms — JS `.toString()` preserves parens.
        //   uc => uc.user_id == $$
        //   (uc) => uc.user_id == $$
        //   (uc, idx) => ...
        const m = str.match(/^\s*(?:\(\s*([\w\d$_]+)[^)]*\)|([\w\d$_]+))\s*=>/);
        if(m){
            return m[1] || m[2];
        }
        // Fallback to previous behavior: first non-space char
        const clean = str.replace(/\s/g, '');
        return clean.substring(0, 1);
    }

    isMapped(name, maps){
        for (const item in maps) {
            const map = maps[item];
            if(tools.capitalizeFirstLetter(name) === map.name){
                return true
            }
        }
        return false;
    }

    extractInside(str, fname) {
        if(this.isFunction(fname)){
            const startIndex = str.indexOf(fname) + fname.length;
            const stack = [];
            for (let i = startIndex; i < str.length; i++) {
                if(str[i] === '(') {
                    stack.push(str[i]);

                } else if (str[i] === ')') {
                    stack.pop();
                }
                if(stack.length === 0) {
                    return str.substring(startIndex+1, i);
                }
            }
            return str;
        }
        else{
            return null;
        }
    }
    
    isFunction(func){
        const funcList = [ "like", "ilike", "any"]
        for(let i =0; i < funcList.length; i++){
            if(funcList[i] === func){
                return true
            }
        }
        return false;
    }

}

export default queryScript;
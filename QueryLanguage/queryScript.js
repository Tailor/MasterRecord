// version 0.0.9

import tools from '../Tools.js';
import QueryParameters from './queryParameters.js';
import { parseArithmetic } from './arithSql.js';

// Escape special regex characters so user-supplied names can be safely
// interpolated into RegExp constructors (prevents "Unmatched ')'" etc.)
function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class queryScript{

    constructor(){
        this.parameters = new QueryParameters();
        // Initialize script.parameters reference
        this.script.parameters = this.parameters;
    }

    script = {
        select : false,
        where: false,
        and : [],
        include : [],
        raw: false,
        entity : "",
        entityMap : [],
        take : 0,
        skip: 0,
        orderBy : false,
        orderByDesc : false,
        // Full-text search config: { columns: [...], query: '...' } when set.
        // Engine-specific buildQuery() turns this into FTS5 MATCH, tsvector @@,
        // or MATCH AGAINST and adds a __rank column.
        search : false,
        parentName : "",
        // Subqueries used as .any() values: { __mrsub0__: 'SELECT ...' }.
        // The engines put each in place of its token in an IN list.
        subqueries : {},
        lock : null,
        parameters: null  // Will hold QueryParameters instance
    };


    reset(){
        this.parameters.reset();
        this.script = {
            select : false,
            where: false,
            and : [],
            include : [],
            raw: false,
            entity : "",
            entityMap : [],
            take : 0,
            skip: 0,
            orderBy : false,
            orderByDesc : false,
            search : false,
            parentName : "",
            subqueries : {},
        lock : null,
            parameters: this.parameters
        };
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

    // this gets called when you skip a where clause
    skipClause(entityName){
        //this.buildScript(text, "skipClause", this.script, entityName);
        this.script.entityMap.push({
            name: entityName,
            entity : "ran"
        });
        this.script.parentName = entityName;
        return this.script;
    }

    include(text, entityName){
        this.buildScript(text, "include", this.script, entityName);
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

    buildScript(text, type, obj, entityName){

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

        if(type === "include"){
            if(cachedExpr.selectFields){
                if(!this.isMapped(cachedExpr.selectFields[0], obj.entityMap)){
                    obj.entityMap.push({
                        name: tools.capitalizeFirstLetter(cachedExpr.selectFields[0]),
                        entity : tools.getRandomLetter(1, obj.entityMap)
                    });
                }
            };
        }

        this.describeExpressionParts(cachedExpr[entityName]);
        this.describeExpressionPartsFunctions(cachedExpr[entityName], querySections.functions);
        if(type === "include" || type === "and"){
            obj[type].push(cachedExpr);
        }
        else if(type === "where"){
            // If where already exists, merge new expressions into existing where so multiple
            // chained where(...) calls combine into a single WHERE clause (joined by AND).
            if(obj.where && obj.where[entityName] && cachedExpr[entityName]){
                const existingQuery = obj.where[entityName].query || {};
                const incomingQuery = cachedExpr[entityName].query || {};
                const existingExprs = existingQuery.expressions || [];
                const incomingExprs = (incomingQuery.expressions || []).map(e => ({...e}));

                // Avoid OR-group id collisions across separate where calls by offsetting
                // incoming group ids by the max existing group id.
                let maxGroup = 0;
                for(let i = 0; i < existingExprs.length; i++){
                    const g = existingExprs[i] && existingExprs[i].group;
                    if(typeof g === 'number' && g > maxGroup){ maxGroup = g; }
                }
                for(let i = 0; i < incomingExprs.length; i++){
                    if(typeof incomingExprs[i].group === 'number'){
                        incomingExprs[i].group = incomingExprs[i].group + maxGroup;
                    }
                }

                existingQuery.expressions = existingExprs.concat(incomingExprs);

                // Merge selectFields for completeness (not strictly required for WHERE)
                const existingFields = existingQuery.selectFields || [];
                const incomingFields = incomingQuery.selectFields || [];
                const mergedFields = existingFields.concat(incomingFields.filter(f => existingFields.indexOf(f) === -1));
                if(mergedFields.length > 0){ existingQuery.selectFields = mergedFields; }

                // Keep original obj.where; just ensure parentName is set correctly
                obj.parentName = entityName;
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
        + "\\.((?:\\.?[\\w\\d_\\$]+)+)(?:\\((.*?)\\))?(?:\\s*((?:===)|(?:!==)|(?:<=)|(?:>=)|(?:==)|(?:!=)|(?:in)|>|<|(?:=))\\s*(.*))?")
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
        part.inside = part.inside.replaceAll("&&", " and ");
        part.query = part.query.replaceAll("&&", " and ");
        part.inside = part.inside.replaceAll("||", " or ");
        part.query = part.query.replaceAll("||", " or ");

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
            items.push({ name: fName, query: query, inside: query, parentFeild: this.getParentField(text, `${fName}(${query})`), input: text });
            // keep the dot: `x.k.func`
            text = text.slice(0, m.index + 1) + 'func' + text.slice(close + 1);
            re.lastIndex = m.index + 1 + 'func'.length;
        }
        return {
            functions: items,
            query : text
        };
    }

    getParentField(text, funcName){
       const split = text.split(".");
       for (let i = 0; i < split.length; i++) {

            if(split[i].includes(funcName)){
                return split[i -1];
            }
        }
        return "";
    }

    findExpression(fieldName, expression){
        // loop through and find expression
        // The first condition on this column that no function (.any, .like)
        // has claimed yet: functions are applied in the order they appear, so
        // `c.board_id.any($$) && !c.board_id.any($$)` gives each its own.
        // `x == null || !x.any($$)`: the call left a bare `x` atom (func 'exists');
        // that atom is the one to claim, not an earlier comparison on x.
        for (const key in expression) {
           const e = expression[key];
           if(e.field === fieldName && !e.isFunction && e.func === 'exists' && e.arg === undefined){
            return e
           }
        }
        for (const key in expression) {
           if(expression[key].field === fieldName && !expression[key].isFunction){
            return expression[key]
           }
        }
        for (const key in expression) {
           if(expression[key].field === fieldName){
            return expression[key]
           }
        }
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
                    const scriptInner =  {
                        select : false,
                        where: false,
                        and : [],
                        include : [],
                        raw: false,
                        entity : "",
                        entityMap : [],
                        take : 0,
                        skip: 0,
                        orderBy : false,
                        orderByDesc : false
                    };
                    
                    if(part.name === "where"){
                        // TODO: we need to Get this working 
                        // recall to parse inner query of function that is being called 
                        this.buildScript(part.inside, part.name, scriptInner, part.parentFeild);
                        part.parentName = scriptInner.parentName;
                        part.entity = scriptInner.where.entity;
                        part.expr = scriptInner.where.expr;
                        part.selectFields = scriptInner.where.selectFields;
                        part[scriptInner.parentName] = scriptInner.where[scriptInner.parentName];
                    }
                    if(part.name === "include"){
                        // TODO: we need to Get this working 
                        // recall to parse inner query of function that is being called 
                        this.buildScript(part.inside, part.name, scriptInner, part.parentFeild);
                        part.parentName = scriptInner.parentName;
                        part.entity = scriptInner.include.entity;
                        part.expr = scriptInner.include.expr;
                        part.selectFields = scriptInner.include.selectFields;
                        part[scriptInner.parentName] = scriptInner.include[scriptInner.parentName];
    
                    }
                    if(part.name === "select"){
                        // TODO: we need to Get this working 
                        // recall to parse inner query of function that is being called 
                        this.buildScript(part.inside, part.name, scriptInner, part.parentFeild);
                        part.parentName = scriptInner.parentName;
                        part.entity = scriptInner.select.entity;
                        part.expr = scriptInner.select.expr;
                        part.selectFields = scriptInner.select.selectFields;
                        part[scriptInner.parentName] = scriptInner.select[scriptInner.parentName];
                    }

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
                        expre.func = expre.negate === true ? "NOT IN" : "IN";
                        delete expre.negate;
                        expre.arg = `(${part.query})`;
                        expre.isFunction = true;
                        }
                    }

                    if(part.name === "like" || part.name === "ilike"){
                        // r.first_name.like($$) / .ilike($$) (case-insensitive); !r.x.like($$) is NOT LIKE.
                        var expre = this.findExpression(part.parentFeild, cachedExpr.query.expressions)
                        expre.func = (expre.negate === true ? "not " : "") + part.name;
                        delete expre.negate;
                        expre.arg = part.query;
                        expre.isFunction = true;
                    }

                }
                else{
                throw "Cannot have inner functions unless its a Where, Include, Select or Like caluse"
                }  
            }
        }
        
    }

    describeExpressionParts(parts) {
        if(parts.query) {
            let  match, fields, func, arg;
            const part = {};
            part.inside = parts.query.query;
            part.expressions = [];
            const partQuery = part.inside;
            const entity =  this.getEntity(partQuery);
            const exprPartRegExp = this.OPERATORS_REGEX(entity);
            // check if query contains an AND.
            // Drop the lambda head (`r =>` or `(r) =>`) so a first segment
            // like `(a or b)` starts with its parenthesis.
            const normalized = partQuery.replace(/\s+/g, ' ').trim().replace(/^(?:\([^)]*\)|[\w$]+)\s*=>\s*/, '');
            // Split on AND, then each AND segment on OR, only at the top level
            // (outside parentheses and quotes). An OR term may itself be a
            // parenthesised AND (`a || (b && c)`): its atoms share a `sub` id
            // and the engines write them as one `(b and c)` term.
            const splitByAnd = this.splitTopLevel(normalized, 'and');
            let groupId = 0;
            let subId = 0;
            for (const splitAnds in splitByAnd) {
                // `a && (b || c)`: the AND segment is `(b or c)`. Strip the
                // parentheses that wrap the whole segment before splitting it on OR.
                const token = this.stripWrappingParens(splitByAnd[splitAnds]);
                const orTerms = this.splitTopLevel(token, 'or');
                const hasOrGroup = orTerms.length > 1;
                const currentGroup = hasOrGroup ? (++groupId) : null;
                const orParts = [];
                for (const term of orTerms){
                    const inner = this.stripWrappingParens(term);
                    const ands = this.splitTopLevel(inner, 'and');
                    // `(a && b)` on its own is just two AND conditions; inside an
                    // OR group its atoms share a `sub` id.
                    const sub = hasOrGroup && ands.length > 1 ? ++subId : null;
                    for (const atom of ands){
                        const bare = this.stripWrappingParens(atom);
                        if (this.splitTopLevel(bare, 'or').length > 1 || this.splitTopLevel(bare, 'and').length > 1) {
                            throw new Error(`masterrecord: the condition '${partQuery.trim()}' nests groups too deeply. One level is supported: a && (b || c) and a || (b && c). Split it into two where()/and() calls.`);
                        }
                        orParts.push({ text: bare, sub });
                    }
                }
                for (const idx in orParts){
                    let segment = orParts[idx].text;
                    const segSub = orParts[idx].sub;
                    // strip wrapping parentheses pairs repeatedly
                    segment = segment.trim();
                    while(segment.startsWith('(') && segment.endsWith(')')){
                        segment = segment.slice(1, -1).trim();
                    }
                    // detect unary negation like '!r.field'
                    let isNegated = false;
                    const negationMatch = segment.match(/^\s*!+\s*/);
                    if(negationMatch){
                        isNegated = true;
                        segment = segment.replace(/^\s*!+\s*/, '');
                        // `!(a + b >= c)`: the parentheses follow the `!`.
                        if (segment.startsWith('(')) segment = this.stripWrappingParens(segment).trim();
                    }
                    // Arithmetic (`b.used + b.held + $$ <= b.limit`) or a value on the
                    // left (`$$ > b.used`). Throws for a condition it cannot read,
                    // which the pattern below would otherwise cut short silently.
                    const arith = parseArithmetic(segment, entity);
                    if (arith) {
                        if (isNegated) arith.negate = true;
                        part.entity = entity;
                        const col = arith.left.concat(arith.right).find(t => t.column);
                        const exprObj = { field: col ? col.column : 'id', func: 'arith', arg: undefined, arith };
                        if(currentGroup){ exprObj.group = currentGroup; }
                        if(currentGroup && segSub){ exprObj.sub = segSub; }
                        part.expressions.push(exprObj);
                        parts.query = part;
                        continue;
                    }
                    if ((match = segment.match(exprPartRegExp))) {
                        fields = match[1].split(".");
                        func = (match[2] ? fields[fields.length - 1] : (match[3] || "exists"));
                        if (func === "==" || func === "===") {
                            func = "=";
                        }
                        else if (func === "!==") {
                            func = "!=";
                        }
                        arg = match[2] || match[4];
                        // `r.used < r.limit`: the right side is another column of the same row.
                        let argColumn = null;
                        if (!match[2] && typeof arg === 'string') {
                            const cm = arg.trim().match(new RegExp('^' + escapeRegExp(entity) + '\\.([A-Za-z_][A-Za-z0-9_]*)$'));
                            if (cm) argColumn = cm[1];
                        }
                        if (arg === "true" || arg === "false") {
                            arg = arg === "true";
                        }
                        else if (arg && arg.charAt(0) === arg.charAt(arg.length - 1) && (arg.charAt(0) === "'" || arg.charAt(0) === '"')) {
                            arg = arg.slice(1, -1);
                        }
                        part.entity = entity;
                        const exprObj = {
                            field: fields[0],
                            func : func.toLowerCase(),
                            arg : arg
                        };
                        // For bare field checks (exists) without explicit arg, carry negation forward
                        if(exprObj.func === 'exists' && typeof exprObj.arg === 'undefined' && isNegated){
                            exprObj.negate = true;
                        }
                        if(argColumn){ exprObj.argColumn = argColumn; }
                        if(currentGroup){ exprObj.group = currentGroup; }
                        if(currentGroup && segSub){ exprObj.sub = segSub; }
                        part.expressions.push(exprObj);
                        parts.query =  part;
                    }
                }
            }
        }

        return parts;
    }

    /**
     * Split `text` on the word `and` / `or` where it stands outside any
     * parentheses and quotes: 'a and (b or c)' on 'or' -> ['a and (b or c)'].
     */
    splitTopLevel(text, word){
        const out = [];
        const t = String(text);
        const needle = ` ${word} `;
        let depth = 0, quote = null, start = 0;
        for(let i = 0; i < t.length; i++){
            const ch = t[i];
            if(quote){ if(ch === quote && t[i - 1] !== '\\') quote = null; continue; }
            if(ch === "'" || ch === '"' || ch === '`'){ quote = ch; continue; }
            if(ch === '(') depth++;
            else if(ch === ')') depth--;
            else if(depth === 0 && t.startsWith(needle, i)){
                out.push(t.slice(start, i));
                start = i + needle.length;
                i = start - 1;
            }
        }
        out.push(t.slice(start));
        return out.map(s => s.trim()).filter(s => s.length);
    }

    /** `(x)` -> `x`, repeatedly, only when the first parenthesis closes at the end. */
    stripWrappingParens(text){
        let t = String(text).trim();
        while(t.startsWith('(') && t.endsWith(')')){
            let depth = 0, wrapsAll = true;
            for(let i = 0; i < t.length; i++){
                if(t[i] === '(') depth++;
                else if(t[i] === ')') depth--;
                if(depth === 0 && i < t.length - 1){ wrapsAll = false; break; }
            }
            if(!wrapsAll) break;
            t = t.slice(1, -1).trim();
        }
        return t;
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

    //const res1 = extractInside(`User.include(a => a.Profile.where(r => r.name.startWith(i))).single()`, 'where');
    // const res2 = extractInside(`User.include(a => a.Profile.select(r => r.name === "rick")).single()`, 'select');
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
        const funcList = [ "include", "like", "ilike", "any"]
        for(let i =0; i < funcList.length; i++){
            if(funcList[i] === func){
                return true
            }
        }
        return false;
    }

}

export default queryScript;
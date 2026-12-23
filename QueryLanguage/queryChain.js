// How one query becomes the next, for ctx.X and for joins.
//
// Every clause gives a new query, and asking one changes nothing in it:
//
//   const open = ctx.Card.where('c => c.done == 0');
//   const total = await open.count();
//   const page = await open.orderBy('c => c.id').take(20).toList();   // the same rows
//   await open.executeDelete();                                       // and the same again, not only the page
//
//   const cards = ctx.Card;
//   await cards.where(a).toList(); await cards.where(b).toList();     // two queries
//
// A clause whose result is thrown away counts as well, so conditions can be added step by step:
//
//   const q = ctx.Card.where(a);
//   if (b) q.and(b);                                                  // q has both from here on
//   await q.toList();
//
// JavaScript does not say whether a result was thrown away. So a query remembers the last one made from it (`__next`)
// until that one is asked by its own name. A query that is used again before then stands for it (`__stands`): its
// conditions are never lost, which would make a delete reach further than written. When the other one turns out to be
// in use too, the two cannot be told apart, and it says so instead of answering with the conditions of both.

const MIXED = 'masterrecord: another query was started from the same variable before this one was asked, and it has the '
    + 'conditions of both. Ask each query before you start the next one, or start each from the context: ctx.X.where(...).';

export default class QueryChain {
    __from = null;      // the query this one was made from
    __next = null;      // the last query made from this one, until it is asked by its own name
    __stands = false;   // used again while it had a next one: it stands for that one from then on
    __passed = false;   // another query stands for this one

    /** What a call on this query is about: the query itself, or the one it stands for. */
    __latest(){
        if(this.__passed) throw new Error(MIXED);
        if(!this.__next) return this;
        this.__stands = true;
        let q = this;
        while(q.__next){ q = q.__next; q.__passed = true; }
        this.__next = q;
        return q;
    }

    /** A new query: this one and what `change` adds to it. */
    __with(change){
        const from = this.__latest();
        const next = from.__copy();
        change(next);
        // Only now: a clause that was refused leaves the query as it was.
        next.__from = from;
        from.__next = next;
        return next;
    }

    /** This query is used by its own name, so the ones it was made from are free to start another. */
    __used(){
        for(let q = this, from = q.__from; from; q = from, from = q.__from){
            if(!from.__stands && from.__next === q) from.__next = null;
        }
        return this;
    }

    /** What an ending runs: a copy of its own, to which it adds a row limit, the query filters and so on. */
    __run(){
        return this.__latest().__used().__copy();
    }

    /** The same for an ending that only looks at which rows match: an order or a page made from this query changes nothing. */
    __runOnRows(){
        let q = this;
        while(q.__next) q = q.__next;
        return q !== this && !this.__passed && this.__sameRows(q) ? this.__used().__copy() : this.__run();
    }
}

/**
 * Whose statement is it? (1.49.0)
 *
 * PostgreSQL and MySQL contexts made from the same settings share one engine,
 * and an engine has one transaction open at a time. A statement belongs in that
 * transaction only when the code that sends it was called from inside it; a
 * statement of another request goes to the pool like any other.
 *
 * The calling code is followed with AsyncLocalStorage: a chain of
 * { txn, inside, parent }, innermost first. `txn` is what the engine made when
 * the transaction began, so work that outlives its transaction is not taken
 * for part of the next one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const flow = new AsyncLocalStorage();

/** Run `fn` as part of the open transaction `txn` (inside) or as somebody else's work (not inside). */
export function runAs(txn, inside, fn) {
    if (!txn) return fn();
    // What has ended says nothing any more: leaving it out keeps the chain short.
    let parent = flow.getStore();
    while (parent && parent.txn.ended) parent = parent.parent;
    if (parent && parent.txn === txn && parent.inside === inside) return fn();
    return flow.run({ txn, inside, parent }, fn);
}

/** What is known of the running code: called from inside `txn` (true), somebody else's (false), or undefined. */
export function knownInside(txn) {
    for (let at = flow.getStore(); at; at = at.parent) if (at.txn === txn) return at.inside;
    return undefined;
}

/**
 * Does a statement that reaches the engine now belong in its open transaction?
 * beginTransaction() has no function to follow, so a statement nothing is known
 * of counts as its own (a migration's, say); every query of another context
 * says whose it is (context._asItself).
 */
export function isInside(txn) {
    return !!txn && (knownInside(txn) ?? !txn.followed);
}

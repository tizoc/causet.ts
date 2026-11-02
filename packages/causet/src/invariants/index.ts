// The causet/invariants entry point: checks of the whole State a Store runs
// after every root input (`Store.addInvariant`), the step each is told of,
// and `Invariants`, taken with their memory to the Store that replaces one
// after a restart (`Store.takeInvariants`, `Store.restoreInvariants`).

export { type InvariantCheck, type InvariantStep, Invariants } from "../store.ts";

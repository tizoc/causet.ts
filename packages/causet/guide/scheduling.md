The causet guide's TypeScript examples for its scheduling page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: fifo-order -->
```ts
import assert from "node:assert/strict";
import { component, message, rootPath, Store } from "causet";
import { TraceLog } from "causet/observers";

type Step =
  | { readonly kind: "steps.start" }
  | { readonly kind: "steps.a" }
  | { readonly kind: "steps.a_child" }
  | { readonly kind: "steps.c" }
  | { readonly kind: "steps.from_effect" };
const step = message<Step>("steps.action");

type B = { readonly kind: "steps.b" };
const b = message<B>("steps.effect");

const steps = component<undefined>()({
  name: "steps",
  actions: step,
  effects: b,
  reduce(ctx, action) {
    switch (action.kind) {
      case "steps.start":
        ctx.emitAction({ kind: "steps.a" });
        ctx.emitEffect({ kind: "steps.b" });
        ctx.emitAction({ kind: "steps.c" });
        break;
      case "steps.a":
        ctx.emitAction({ kind: "steps.a_child" });
        break;
      default:
        break;
    }
  },
  handle(ctx) {
    ctx.dispatch({ kind: "steps.from_effect" });
  },
});

const { store } = Store.startOrThrow(steps, { state: undefined, services: undefined });
const mount = store.mountOrThrow(rootPath(steps));

const log = new TraceLog();
store.addObserver(log);
store.dispatchOrThrow(mount, { kind: "steps.start" });

const trace = log.entries;
assert.deepEqual(
  trace.map((e) => e.kind),
  ["steps.start", "steps.a", "steps.a_child", "steps.b", "steps.from_effect", "steps.c"],
);
// Every execution has its own ID, strictly increasing...
assert.ok(trace.every((e, i) => i === 0 || (trace[i - 1]?.id ?? 0) < e.id));
// ...and names the execution that caused it.
assert.equal(trace[2]?.causal, trace[1]?.id); // a_child was emitted by a
assert.equal(trace[4]?.causal, trace[3]?.id); // from_effect was dispatched by b
```

<!-- snippet: refused-at-root -->
```ts
import assert from "node:assert/strict";
import { open } from "causet/guide";

const shop = open();
// An empty cart cannot check out.
const outcome = shop.store.dispatchTo(shop.cart, { kind: "cart.checkout" });
assert.deepEqual(outcome, { ok: true, outcome: "disabled" });
assert.equal(shop.store.executions, 0);
```

<!-- snippet: root-guard -->
```ts
# import { child, component, field, message } from "causet";
#
# interface SyncState {
#   readonly asked: readonly number[];
# }
# type SyncAction = { readonly kind: "sync.request"; readonly peer: number };
#
# const sync = component<SyncState>()({
#   name: "sync",
#   actions: message<SyncAction>("sync.action"),
#   reduce(ctx, action) {
#     ctx.update((s) => ({ asked: [...s.asked, action.peer] }));
#   },
# });
#
# interface ChainState {
#   readonly sync: SyncState;
# }
# type ChainAction = { readonly kind: "chain.synced" };
# const syncSlot = child<ChainState>()("sync", sync);
#
# const chain = component<ChainState>()({
#   name: "chain",
#   actions: message<ChainAction>("chain.action"),
#   reduce() {},
#   register(r) {
#     r.child(syncSlot, { lens: field("sync") });
#   },
# });
#
# interface NodeState {
#   readonly peers: readonly number[];
#   readonly chain: ChainState;
# }
# type NodeAction = { readonly kind: "node.connect"; readonly peer: number };
# const chainSlot = child<NodeState>()("chain", chain);
#
# const nodeRoot = component<NodeState>()({
#   name: "node",
#   actions: message<NodeAction>("node.action"),
#   reduce(ctx, action) {
#     ctx.update((s) => ({ ...s, peers: [...s.peers, action.peer] }));
#   },
#   register(r) {
#     r.child(chainSlot, { lens: field("chain") });
#   },
# });
#
import assert from "node:assert/strict";
import { Registry, rootPath, Store } from "causet";

const registry = new Registry<NodeState, undefined>();
registry.root(nodeRoot);
// Sync, two levels down, may ask only a peer the node is connected to.
registry.admit(rootPath(nodeRoot).child(chainSlot).child(syncSlot), (node, _sync, action) => {
  switch (action.kind) {
    case "sync.request":
      return node.peers.includes(action.peer);
  }
});
const protocol = registry.freezeOrThrow();
const state: NodeState = { peers: [1, 2], chain: { sync: { asked: [] } } };
const { store } = Store.open(protocol, { state, services: undefined });
const syncMount = store.mountOrThrow(rootPath(nodeRoot).child(chainSlot).child(syncSlot));

const asked = store.dispatchTo(syncMount, { kind: "sync.request", peer: 1 });
assert.deepEqual(asked, { ok: true, outcome: "executed" });
const refused = store.dispatchTo(syncMount, { kind: "sync.request", peer: 9 });
assert.deepEqual(refused, { ok: true, outcome: "disabled" });
assert.deepEqual(store.state.chain.sync.asked, [1]);
```

<!-- snippet: drain-events -->
```ts
import assert from "node:assert/strict";
import { open } from "causet/guide";

const shop = open();
shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount: 500 });
// The gateway has answered; the answer waits on the bus until drained.
assert.equal(shop.store.state.payments.pending.size, 1);
assert.deepEqual(shop.store.drainEvents(16), { ok: true, delivered: 1 });
assert.deepEqual(shop.store.state.payments.declined, [500]);
```

<!-- snippet: fault -->
```ts
import assert from "node:assert/strict";
import { component, message, rootPath, Store } from "causet";

type Fragile = { readonly kind: "fragile.fine" } | { readonly kind: "fragile.break" };
const fragile = message<Fragile>("fragile.action");

const glass = component<number>()({
  name: "glass",
  actions: fragile,
  reduce(ctx, action) {
    ctx.update((n) => n + 1);
    if (action.kind === "fragile.break") throw new Error("broke");
  },
});

const { store } = Store.startOrThrow(glass, { state: 0, services: undefined });
const mount = store.mountOrThrow(rootPath(glass));

const faulted = { ok: false, error: { kind: "faulted", message: "broke" } };
assert.deepEqual(store.dispatchTo(mount, { kind: "fragile.break" }), faulted);
assert.deepEqual(store.dispatchTo(mount, { kind: "fragile.fine" }), faulted);
assert.equal(store.state, 1); // the reducer's change before the throw stays
assert.equal(store.fault, "broke");
```

<!-- snippet: bug-report -->
```ts
import assert from "node:assert/strict";
import { bugCondition, component, message, rootPath, SortedMap, Store } from "causet";
import { BugLog } from "causet/observers";

interface Shelf {
  readonly titles: readonly string[];
  /** Positions in `titles`, by title. */
  readonly index: SortedMap<string, number>;
}

/** A helper with no context: the report finds its Store by itself. */
function take(shelf: Shelf, title: string): readonly [Shelf, string | undefined] {
  const at = shelf.index.get(title);
  if (at === undefined) return [shelf, undefined];
  const rest = { ...shelf, index: shelf.index.delete(title) };
  const found = rest.titles[at];
  if (found === undefined) {
    bugCondition("the index names a title the shelf does not have", { title, at });
    return [rest, undefined]; // the fallback: as if it were not there
  }
  return [rest, found];
}

type Take = { readonly kind: "shelf.take"; readonly title: string };
const takeAction = message<Take>("shelf.action");

const shelves = component<Shelf>()({
  name: "shelves",
  actions: takeAction,
  reduce(ctx, { title }) {
    ctx.update((shelf) => take(shelf, title)[0]);
  },
});

const broken: Shelf = { titles: [], index: SortedMap.empty<string, number>().set("Dune", 3) };
const { store } = Store.startOrThrow(shelves, { state: broken, services: undefined });
const log = new BugLog();
store.addObserver(log);
const mount = store.mountOrThrow(rootPath(shelves));

// The Store keeps running: the fallback ran.
const outcome = store.dispatchTo(mount, { kind: "shelf.take", title: "Dune" });
assert.deepEqual(outcome, { ok: true, outcome: "executed" });
assert.equal(log.reports.length, 1);
const [report] = log.reports;
assert.equal(report?.place?.phase.kind, "reducer");
assert.equal(report?.place?.path, "/");
assert.deepEqual(report?.fields[1], ["at", "3"]);
```

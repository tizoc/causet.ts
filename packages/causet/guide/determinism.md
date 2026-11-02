The causet guide's TypeScript examples for its determinism page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: repeat-run -->
```ts
import assert from "node:assert/strict";
import { ManualClock } from "causet";
import { open } from "causet/guide";
import { TraceLog } from "causet/observers";

function run() {
  const shop = open({ clock: new ManualClock(1_000) });
  const log = new TraceLog();
  shop.store.addObserver(log);
  shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
  shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
  shop.store.drainEvents(16);
  const trace = log.entries.map((e) => [e.id, e.causal, e.kind, e.path]);
  return { trace, state: shop.store.state };
}

// Two runs: the same executions in the same order, the same end.
const [first, second] = [run(), run()];
assert.deepEqual(first, second);
// `Pending` keeps its requests in a private field, which `deepEqual` does
// not see: it is compared with its own `equals`.
assert.ok(first.state.payments.pending.equals(second.state.payments.pending));
```

<!-- snippet: pending-session -->
```ts
import assert from "node:assert/strict";
import { ManualClock, type RequestId } from "causet";
import { open } from "causet/guide";

function pending(): RequestId {
  const shop = open({ clock: new ManualClock(1_000) });
  shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount: 7 });
  // The answer is not drained.
  const [first] = shop.store.state.payments.pending.entries();
  return first?.[0] ?? assert.fail("a charge is pending");
}

const [first, second] = [pending(), pending()];
assert.notEqual(first.session, second.session); // each run's own
assert.deepEqual([first.execution, first.index], [second.execution, second.index]);
```

<!-- snippet: stamps -->
```ts
import { component, message, type Timestamp } from "causet";

type Stamp = { readonly kind: "stamp.now" };
const stamp = message<Stamp>("stamp.action");

/** Keeps the time of every Action it reduced. */
const stamps = component<readonly Timestamp[]>()({
  name: "stamps",
  actions: stamp,
  reduce(ctx, _now, meta) {
    // The execution's time, never the system clock's.
    ctx.update((times) => [...times, meta.time]);
  },
});
```

<!-- snippet: stamps-run -->
```ts
# import { component, message } from "causet";
# type Stamp = { readonly kind: "stamp.now" };
# const stamp = message<Stamp>("stamp.action");
#
# /** Keeps the time of every Action it reduced. */
# const stamps = component<readonly Timestamp[]>()({
#   name: "stamps",
#   actions: stamp,
#   reduce(ctx, _now, meta) {
#     // The execution's time, never the system clock's.
#     ctx.update((times) => [...times, meta.time]);
#   },
# });
#
import assert from "node:assert/strict";
import { ManualClock, rootPath, Store, type Timestamp } from "causet";

const clock = new ManualClock(1_000);
const { store } = Store.startOrThrow(stamps, { state: [], services: undefined, clock });
const m = store.mountOrThrow(rootPath(stamps));

store.dispatchOrThrow(m, { kind: "stamp.now" });
store.dispatchOrThrow(m, { kind: "stamp.now" }); // the clock has not moved
clock.set(5_000);
store.dispatchOrThrow(m, { kind: "stamp.now" });
clock.set(10); // a clock that steps back
store.dispatchOrThrow(m, { kind: "stamp.now" });
assert.deepEqual(store.state, [1_000, 1_000, 5_000, 5_000]);
```

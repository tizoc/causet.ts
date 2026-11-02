The causet guide's TypeScript examples for its running page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: start -->
```ts
import assert from "node:assert/strict";
import { rootPath, Store } from "causet";
import { approveUpTo, cartSlot, empty, shopRoot } from "causet/guide";

const services = { gateway: approveUpTo(100) };
const { store } = Store.startOrThrow(shopRoot, { state: empty, services });
const cart = store.mountOrThrow(rootPath(shopRoot).child(cartSlot));

store.dispatchOrThrow(cart, { kind: "cart.add", item: "tea", price: 4 });
assert.equal(store.state.cart.total, 4);
```

<!-- snippet: assemble -->
```ts
import assert from "node:assert/strict";
import { Registry, rootPath, Store } from "causet";
import {
  approveUpTo,
  cartSlot,
  empty,
  type Gateway,
  paymentsSlot,
  type Shop,
  type ShopServices,
  type ShopState,
  shopRoot,
} from "causet/guide";
import { eventBus } from "causet/hosting";

/** The shop, assembled by hand: a Protocol, its bus, a Store and its mounts. */
function open(gateway: Gateway, workerCapacity = 64): Shop {
  const registry = new Registry<ShopState, ShopServices>();
  registry.root(shopRoot); // registers the whole tree
  const protocol = registry.freezeOrThrow(); // throws with every problem found

  const { sink, inbox } = eventBus(protocol, { workerCapacity });
  const created = Store.create(protocol, { state: empty, services: { gateway }, inbox });
  if (!created.ok) throw new Error("the bus belongs to another Protocol");

  const root = rootPath(shopRoot);
  const cart = protocol.resolveOrThrow(root.child(cartSlot));
  const payments = protocol.resolveOrThrow(root.child(paymentsSlot));
  return { store: created.store, sink, cart, payments };
}

const shop = open(approveUpTo(100));
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
shop.store.drainEvents(16);
assert.deepEqual(shop.store.state.payments.paid, [4]);
```

<!-- snippet: event-readiness -->
```ts
import assert from "node:assert/strict";
import { open } from "causet/guide";

const shop = open();
const ready = shop.store.readiness();
let driverPending = false;
// An event-loop integration would schedule its driver here.
const registered = ready.subscribe(() => {
  driverPending = true;
});
assert.ok(registered.ok);
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
assert.ok(driverPending);
assert.equal(ready.current(), "events");
assert.deepEqual(shop.store.state.payments.paid, []);
shop.store.drainEvents(64);
assert.deepEqual(shop.store.state.payments.paid, [4]);
registered.subscription.cancel();
shop.store.close();
assert.equal(ready.current(), "closed");
```

<!-- snippet: registration-problems -->
```ts
import assert from "node:assert/strict";
import { child, component, field, Registry } from "causet";
import { cart, payments, type ShopServices, type ShopState, shopAction } from "causet/guide";

const first = child<ShopState>()("cart", cart);
const second = child<ShopState>()("cart", cart);
const pay = child<ShopState>()("payments", payments);

/** A root that gets its wiring wrong three ways. */
const miswired = component<ShopState, ShopServices>()({
  name: "miswired",
  actions: shopAction,
  reduce() {},
  register(r) {
    // The cart reports Outputs, and nothing lowers them.
    r.child(first, { lens: field("cart") });
    // A second slot with the same name.
    r.child(second, { lens: field("cart") });
    // Payments has Effects, and no Service projection reaches it.
    r.child(pay, { lens: field("payments") });
  },
});

const registry = new Registry<ShopState, ShopServices>();
registry.root(miswired);
assert.deepEqual(registry.freeze(), {
  ok: false,
  problems: [
    { kind: "noLowerer", path: "/cart" },
    { kind: "slotBoundTwice", path: "/cart" },
    { kind: "noServiceProjection", path: "/payments", at: "/payments" },
  ],
});
```

<!-- snippet: store-errors -->
```ts
import assert from "node:assert/strict";
import { RequestId, rootPath, Store } from "causet";
import {
  approveUpTo,
  type Charged,
  cartSlot,
  charged,
  empty,
  type Gateway,
  open,
  paymentsSlot,
  protocol,
  shopRoot,
} from "causet/guide";
import { eventBus } from "causet/hosting";

// A bus made for one Protocol, given to a Store of another.
const { inbox } = eventBus(protocol(), { workerCapacity: 64 });
const services = { gateway: approveUpTo(100) };
const refused = Store.create(protocol(), { state: empty, services, inbox });
assert.deepEqual(refused, { ok: false, error: { kind: "foreignBus" } });

// A Mount resolved against another Protocol.
const shop = open();
const foreign = protocol().resolveOrThrow(rootPath(shopRoot).child(cartSlot));
const wrong = shop.store.dispatchTo(foreign, { kind: "cart.checkout" });
assert.deepEqual(wrong, { ok: false, error: { kind: "foreignMount" } });

/** A gateway whose code throws. */
const down: Gateway = {
  charge() {
    throw new Error("the gateway is down");
  },
};

// A throw faults the Store: this call and every later one say why...
const proto = protocol();
const bus = eventBus(proto, { workerCapacity: 64 });
const store = Store.createOrThrow(proto, {
  state: empty,
  services: { gateway: down },
  inbox: bus.inbox,
});
const payments = proto.resolveOrThrow(rootPath(shopRoot).child(paymentsSlot));
const faulted = { ok: false, error: { kind: "faulted", message: "the gateway is down" } };
assert.deepEqual(store.dispatchTo(payments, { kind: "payments.charge", amount: 1 }), faulted);
assert.deepEqual(store.drainEvents(16), faulted);

// ...and its bus is closed, as if the Store had been closed.
const request = new RequestId(store.session, 1, 0);
const late: Charged = { kind: "payments.charged", request, approved: true };
assert.deepEqual(bus.sink.trySendTo(payments, charged, late), {
  ok: false,
  error: { kind: "closed", event: late },
});
```

<!-- snippet: wrong-root-types -->
```ts,compile_fail
import { Store } from "causet";
import { protocol } from "causet/guide";
import { eventBus } from "causet/hosting";

// A Protocol is typed by its root State and Services: a Store of other
// types does not compile.
const shop = protocol(); // Protocol<ShopState, ShopServices>
const { inbox } = eventBus(shop, { workerCapacity: 64 });
const store = Store.create(shop, { state: 0, services: undefined, inbox });
```

<!-- snippet: driver-loop -->
```ts
import assert from "node:assert/strict";
# import { Registry, rootPath, Store } from "causet";
# import {
#   cartSlot,
#   empty,
#   type Gateway,
#   paymentsSlot,
#   type Shop,
#   type ShopServices,
#   type ShopState,
#   shopRoot,
# } from "causet/guide";
# import { eventBus } from "causet/hosting";
# function open(gateway: Gateway, workerCapacity: number): Shop {
#   const registry = new Registry<ShopState, ShopServices>();
#   registry.root(shopRoot);
#   const protocol = registry.freezeOrThrow();
#   const { sink, inbox } = eventBus(protocol, { workerCapacity });
#   const store = Store.createOrThrow(protocol, { state: empty, services: { gateway }, inbox });
#   const root = rootPath(shopRoot);
#   const cart = protocol.resolveOrThrow(root.child(cartSlot));
#   const payments = protocol.resolveOrThrow(root.child(paymentsSlot));
#   return { store, sink, cart, payments };
# }

/** Stands in for a call to a payment provider: it settles later. */
async function provider(amount: number): Promise<boolean> {
  return amount <= 100;
}

/** Answers each charge when the provider's promise settles: outside the Store's run. */
const later: Gateway = {
  charge(request, amount, reply) {
    // The reply is kept, and the answer sent when the work is done.
    void provider(amount).then((approved) => {
      // Waits while the worker lane is full; settles with `closed` once the
      // Store is closed or faulted.
      void reply.sendTimeout({ kind: "payments.charged", request, approved }, 5_000);
    });
  },
};

// A worker lane of 2, for 5 charges: some answers wait for room.
const shop = open(later, 2);
for (const amount of [10, 20, 30, 40, 500]) {
  shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount });
}

// The host schedules synchronous, bounded turns on Node's event loop.
const ready = shop.store.readiness();
let scheduled = false;
let stopped = false;
function schedule(): void {
  if (!scheduled && !stopped) { scheduled = true; setImmediate(turn); }
}
function turn(): void {
  scheduled = false;
  if (stopped) return;
  const drained = shop.store.drainEvents(64);
  assert.ok(drained.ok);
  if (shop.store.state.payments.pending.isEmpty()) {
    stopped = true;
    subscription.cancel();
    clearTimeout(deadline);
    assert.deepEqual(shop.store.state.payments.paid, [10, 20, 30, 40]);
    assert.deepEqual(shop.store.state.payments.declined, [500]);
    shop.store.close();
  } else if (ready.current() === "closed") {
    stopped = true;
    subscription.cancel();
    clearTimeout(deadline);
  } else if (ready.current() === "events") schedule();
}
const registered = ready.subscribe(schedule);
if (!registered.ok) throw new Error(registered.error);
const subscription = registered.subscription;
const deadline = setTimeout(() => { throw new Error("payment replies timed out"); }, 5_000);
schedule();

```

<!-- snippet: worker-lane-full -->
```ts
import assert from "node:assert/strict";
import type { Reply, RequestId } from "causet";
import type { Charged } from "causet/guide";
# import { Registry, rootPath, Store } from "causet";
# import {
#   cartSlot,
#   empty,
#   type Gateway,
#   paymentsSlot,
#   type Shop,
#   type ShopServices,
#   type ShopState,
#   shopRoot,
# } from "causet/guide";
# import { eventBus } from "causet/hosting";
# function open(gateway: Gateway, workerCapacity: number): Shop {
#   const registry = new Registry<ShopState, ShopServices>();
#   registry.root(shopRoot);
#   const protocol = registry.freezeOrThrow();
#   const { sink, inbox } = eventBus(protocol, { workerCapacity });
#   const store = Store.createOrThrow(protocol, { state: empty, services: { gateway }, inbox });
#   const root = rootPath(shopRoot);
#   const cart = protocol.resolveOrThrow(root.child(cartSlot));
#   const payments = protocol.resolveOrThrow(root.child(paymentsSlot));
#   return { store, sink, cart, payments };
# }

/** Keeps each charge's reply, to be answered later. */
const parked: Array<readonly [RequestId, Reply<Charged>]> = [];
const keeper: Gateway = {
  charge(request, _amount, reply) {
    parked.push([request, reply]);
  },
};

const shop = open(keeper, 1); // room for one Event
shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount: 10 });
shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount: 20 });
const [[first, a] = [], [second, b] = []] = parked;
assert.ok(first && a && second && b);

// Both are answered outside the Store's run, so to the worker lane, while
// the Store drains nothing.
assert.deepEqual(a.trySend({ kind: "payments.charged", request: first, approved: true }), {
  ok: true,
});
// The lane is full: the Event is handed back, to retry, drop or report.
const answer: Charged = { kind: "payments.charged", request: second, approved: true };
const full = { ok: false, error: { kind: "full", event: answer } };
assert.deepEqual(b.trySend(answer), full);
// Waiting for room gives up after its timeout: the promise settles with `full`.
assert.deepEqual(await b.sendTimeout(answer, 10), full);

assert.deepEqual(shop.store.drainEvents(16), { ok: true, delivered: 1 });
assert.deepEqual(shop.store.state.payments.paid, [10]);
assert.equal(shop.store.state.payments.pending.size, 1); // its answer was never sent
```

<!-- snippet: send-front -->
```ts
import assert from "node:assert/strict";
# import { Registry, rootPath, Store } from "causet";
# import {
#   cartSlot,
#   empty,
#   type Gateway,
#   paymentsSlot,
#   type Shop,
#   type ShopServices,
#   type ShopState,
#   shopRoot,
# } from "causet/guide";
# import { eventBus } from "causet/hosting";
# function open(gateway: Gateway, workerCapacity: number): Shop {
#   const registry = new Registry<ShopState, ShopServices>();
#   registry.root(shopRoot);
#   const protocol = registry.freezeOrThrow();
#   const { sink, inbox } = eventBus(protocol, { workerCapacity });
#   const store = Store.createOrThrow(protocol, { state: empty, services: { gateway }, inbox });
#   const root = rootPath(shopRoot);
#   const cart = protocol.resolveOrThrow(root.child(cartSlot));
#   const payments = protocol.resolveOrThrow(root.child(paymentsSlot));
#   return { store, sink, cart, payments };
# }

/**
 * Answers at once, at the head of its lane: during the Store's run, as here,
 * ahead of everything waiting in the Store lane.
 */
const urgent: Gateway = {
  charge(request, _amount, reply) {
    const sent = reply.sendFront({ kind: "payments.charged", request, approved: true });
    if (!sent.ok) throw new Error("the Store is closed");
  },
};

const shop = open(urgent, 64);
shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount: 1 });
shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount: 2 });
shop.store.drainEvents(16);
// The second answer went ahead of the first.
assert.deepEqual(shop.store.state.payments.paid, [2, 1]);
```

<!-- snippet: shutdown -->
```ts
import assert from "node:assert/strict";
import type { Reply, RequestId } from "causet";
import { type Charged, charged } from "causet/guide";
# import { Registry, rootPath, Store } from "causet";
# import {
#   cartSlot,
#   empty,
#   type Gateway,
#   paymentsSlot,
#   type Shop,
#   type ShopServices,
#   type ShopState,
#   shopRoot,
# } from "causet/guide";
# import { eventBus } from "causet/hosting";
# function open(gateway: Gateway, workerCapacity: number): Shop {
#   const registry = new Registry<ShopState, ShopServices>();
#   registry.root(shopRoot);
#   const protocol = registry.freezeOrThrow();
#   const { sink, inbox } = eventBus(protocol, { workerCapacity });
#   const store = Store.createOrThrow(protocol, { state: empty, services: { gateway }, inbox });
#   const root = rootPath(shopRoot);
#   const cart = protocol.resolveOrThrow(root.child(cartSlot));
#   const payments = protocol.resolveOrThrow(root.child(paymentsSlot));
#   return { store, sink, cart, payments };
# }
# const parked: Array<readonly [RequestId, Reply<Charged>]> = [];
# const keeper: Gateway = {
#   charge(request, _amount, reply) {
#     parked.push([request, reply]);
#   },
# };

const shop = open(keeper, 64);
const ready = shop.store.readiness();
let notified = false;
const registered = ready.subscribe(() => { notified = true; });
assert.ok(registered.ok);
shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount: 10 });
const [[request, reply] = []] = parked;
assert.ok(request && reply);

shop.store.close(); // closes the bus and signals the host
assert.ok(notified);
assert.equal(ready.current(), "closed");
registered.subscription.cancel();

// ...and every later send fails, and hands the Event back.
const answer: Charged = { kind: "payments.charged", request, approved: true };
const closed = { ok: false, error: { kind: "closed", event: answer } };
assert.deepEqual(reply.trySend(answer), closed);
void reply.sendTimeout(answer, 5_000).then((result) => assert.deepEqual(result, closed)); // settles at once
assert.deepEqual(shop.sink.trySendTo(shop.payments, charged, answer), closed);
```

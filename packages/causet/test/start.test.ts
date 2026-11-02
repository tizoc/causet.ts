// Starting a Store in one call: `Store.start` registers the root and makes
// the Store's bus, `Store.open` does the same for a Protocol frozen by hand
// (or a Store's own, `store.protocol`), neither takes an inbox, and
// `store.mount` resolves a path with the Store's own Protocol.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approveUpTo,
  type Charged,
  cart,
  cartSlot,
  charged,
  empty,
  payments,
  paymentsSlot,
  protocol,
  type ShopServices,
  type ShopState,
  shopAction,
  shopRoot,
} from "../src/guide/shop.ts";
import { DEFAULT_WORKER_CAPACITY, eventBus } from "../src/hosting/index.ts";
import {
  child,
  component,
  field,
  ManualClock,
  Registry,
  RequestId,
  rootPath,
  Store,
} from "../src/index.ts";
import { TraceLog } from "../src/observers/index.ts";

const services = (): ShopServices => ({ gateway: approveUpTo(100) });
const root = rootPath(shopRoot);

test("start registers the root and starts a Store on a bus of its own", () => {
  const started = Store.start(shopRoot, {
    state: empty,
    services: services(),
    clock: new ManualClock(1_000),
  });
  assert.ok(started.ok);
  const { store, sink } = started;
  assert.equal(sink, store.sink);
  const log = new TraceLog();
  store.addObserver(log);
  const cartMount = store.mountOrThrow(root.child(cartSlot));
  store.dispatchOrThrow(cartMount, { kind: "cart.add", item: "tea", price: 4 });
  store.dispatchOrThrow(cartMount, { kind: "cart.checkout" });
  assert.deepEqual(store.drainEvents(16), { ok: true, delivered: 1 });
  assert.deepEqual(store.state.payments.paid, [4]);
  assert.ok(log.entries.every((e) => e.time === 1_000));
});

/** A root that gets its wiring wrong three ways, as the guide's running page shows. */
const miswired = component<ShopState, ShopServices>()({
  name: "miswired",
  actions: shopAction,
  reduce() {},
  register(r) {
    r.child(child<ShopState>()("cart", cart), { lens: field("cart") });
    r.child(child<ShopState>()("cart", cart), { lens: field("cart") });
    r.child(child<ShopState>()("payments", payments), { lens: field("payments") });
  },
});

test("start fails with every registration problem, and startOrThrow says them", () => {
  const problems = [
    { kind: "noLowerer", path: "/cart" },
    { kind: "slotBoundTwice", path: "/cart" },
    { kind: "noServiceProjection", path: "/payments", at: "/payments" },
  ];
  assert.deepEqual(Store.start(miswired, { state: empty, services: services() }), {
    ok: false,
    problems,
  });
  const registry = new Registry<ShopState, ShopServices>();
  registry.root(miswired);
  const words = thrown(() => registry.freezeOrThrow());
  assert.match(words, /^causet: .*; .*; /);
  assert.equal(
    thrown(() => Store.startOrThrow(miswired, { state: empty, services: services() })),
    words,
  );
});

/** The message `f` throws. */
function thrown(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  assert.fail("it did not throw");
}

test("open starts Stores on one Protocol, each with a session of its own", () => {
  const shared = protocol();
  const a = Store.open(shared, { state: empty, services: services() });
  const b = Store.open(shared, { state: empty, services: services() });
  assert.notEqual(a.store.session, b.store.session);
  // A mount resolved through one serves every Store of the Protocol.
  const cartMount = a.store.mountOrThrow(root.child(cartSlot));
  b.store.dispatchOrThrow(cartMount, { kind: "cart.add", item: "cup", price: 3 });
  assert.equal(b.store.state.cart.total, 3);
  assert.equal(a.store.state.cart.total, 0);
  // Starting from the root registers a Protocol of its own: its mounts are
  // refused here.
  const other = Store.startOrThrow(shopRoot, { state: empty, services: services() });
  const foreign = other.store.mountOrThrow(root.child(cartSlot));
  assert.deepEqual(a.store.dispatchTo(foreign, { kind: "cart.checkout" }), {
    ok: false,
    error: { kind: "foreignMount" },
  });
});

test("mount answers as the Protocol's resolve does", () => {
  const { store } = Store.startOrThrow(shopRoot, { state: empty, services: services() });
  const resolved = store.mount(root.child(paymentsSlot));
  assert.ok(resolved.ok);
  assert.equal(resolved.mount.path, "/payments");
  const ghost = child<ShopState>()("ghost", cart);
  assert.deepEqual(store.mount(root.child(ghost)), {
    ok: false,
    error: { kind: "noMount", name: "ghost", under: "/" },
  });
  assert.deepEqual(store.mount(rootPath(cart)), {
    ok: false,
    error: { kind: "otherComponent", path: "/" },
  });
  assert.throws(() => store.mountOrThrow(root.child(ghost)), {
    message: "causet: no mount ghost under /",
  });
});

test("mount refuses a path that starts at another root, as the Protocol's resolve does", () => {
  // Its path names /cart, which holds a cart, but it starts at another root.
  const impostor = component<ShopState, ShopServices>()({
    name: "impostor",
    actions: shopAction,
    reduce() {},
  });
  const path = rootPath(impostor).child(child<ShopState>()("cart", cart));
  const { store } = Store.startOrThrow(shopRoot, { state: empty, services: services() });
  const refused = { ok: false, error: { kind: "otherComponent", path: "/" } };
  assert.deepEqual(store.mount(path), refused);
  assert.deepEqual(store.protocol.resolve(path), refused);
  assert.throws(() => store.mountOrThrow(path), {
    message: "causet: / holds another component type",
  });
});

test("a Store's successor opens on its protocol, and the mounts resolved so far stay valid", () => {
  const { store } = Store.startOrThrow(shopRoot, { state: empty, services: services() });
  const cartMount = store.mountOrThrow(root.child(cartSlot));
  store.dispatchOrThrow(cartMount, { kind: "cart.add", item: "tea", price: 4 });
  const next = Store.open(store.protocol, { state: store.state, services: services() });
  assert.equal(next.store.protocol, store.protocol);
  next.store.dispatchOrThrow(cartMount, { kind: "cart.add", item: "cup", price: 3 });
  assert.equal(next.store.state.cart.total, 7);
});

test("start and open take no inbox: the Store's bus is their own", () => {
  const shared = protocol();
  const { sink, inbox } = eventBus(shared, { workerCapacity: 16 });
  const withInbox = { state: empty, services: services(), inbox };
  const calls: [string, () => unknown][] = [
    // @ts-expect-error: open makes the Store's bus
    ["Store.open", () => Store.open(shared, withInbox)],
    // @ts-expect-error: start makes the Store's bus
    ["Store.start", () => Store.start(shopRoot, withInbox)],
    // @ts-expect-error: startOrThrow makes the Store's bus
    ["Store.start", () => Store.startOrThrow(shopRoot, withInbox)],
  ];
  for (const [name, call] of calls) {
    assert.equal(
      thrown(call),
      `causet: ${name} makes the Store's bus and takes no inbox; give a bus made by hand to Store.create`,
    );
  }
  // The inbox is still free, for create: the Events sent to its sink reach
  // the Store that drains it.
  const store = Store.createOrThrow(shared, withInbox);
  const paymentsMount = store.mountOrThrow(root.child(paymentsSlot));
  const answer: Charged = {
    kind: "payments.charged",
    request: new RequestId(store.session, 1, 0),
    approved: true,
  };
  assert.deepEqual(sink.trySendTo(paymentsMount, charged, answer), { ok: true });
  assert.deepEqual(store.drainEvents(16), { ok: true, delivered: 1 });
});

test("the bus start makes holds DEFAULT_WORKER_CAPACITY Events in its worker lane", () => {
  const { store, sink } = Store.startOrThrow(shopRoot, { state: empty, services: services() });
  const paymentsMount = store.mountOrThrow(root.child(paymentsSlot));
  const answer = (index: number): Charged => ({
    kind: "payments.charged",
    request: new RequestId(store.session, 1, index),
    approved: true,
  });
  for (let i = 0; i < DEFAULT_WORKER_CAPACITY; i++) {
    assert.deepEqual(sink.trySendTo(paymentsMount, charged, answer(i)), { ok: true });
  }
  const full = answer(DEFAULT_WORKER_CAPACITY);
  assert.deepEqual(sink.trySendTo(paymentsMount, charged, full), {
    ok: false,
    error: { kind: "full", event: full },
  });
});

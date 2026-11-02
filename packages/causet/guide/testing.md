The causet guide's TypeScript examples for its testing page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: one-node -->
```ts
import assert from "node:assert/strict";
import { ManualClock, rootPath } from "causet";
import { approveUpTo, cartSlot, empty, protocol, shopRoot } from "causet/guide";
import { Node } from "causet/test";

const services = { gateway: approveUpTo(100) };
const clock = new ManualClock(1_000);
const shop = Node.ofProtocol("shop", protocol(), {
  state: empty,
  services,
  session: 1,
  clock,
}).check("every order is paid, declined or pending", (s) => {
  const p = s.payments;
  const ended = p.paid.length + p.declined.length + p.pending.size;
  return ended === s.orders ? undefined : `${s.orders} orders, ${ended} charges`;
});
const cart = shop.mount(rootPath(shopRoot).child(cartSlot));

shop.dispatch(cart, { kind: "cart.add", item: "tea", price: 4 });
shop.dispatch(cart, { kind: "cart.checkout" });
// The gateway answered at once, but its answer is held.
assert.equal(shop.held().length, 1);
assert.equal(shop.state.payments.pending.size, 1);
shop.deliverNext();
assert.deepEqual(shop.state.payments.paid, [4]);
```

<!-- snippet: shared-world -->
```ts
import assert from "node:assert/strict";
import { type ManualClock, type Reply, type RequestId, rootPath, type Timestamp } from "causet";
import { type Charged, cartSlot, empty, type Gateway, protocol, shopRoot } from "causet/guide";
import {
  check,
  Group,
  InFlight,
  Node,
  type Rng,
  Scenario,
  search,
  Swarm,
  type World,
} from "causet/test";

const MS = 1_000_000;
const BUDGET = 200;

/** The bank every shop's gateway reaches: their gateway, and the test's world. */
class Bank implements Gateway, World {
  /** The world's own stream: the answers' delays. */
  readonly #world: Rng;
  readonly #clock: ManualClock;
  readonly #flight = new InFlight<readonly [Reply<Charged>, Charged]>();
  #approved = 0;
  /** The planted bug: approvals are not counted. */
  readonly #forgets: boolean;

  constructor(world: Rng, clock: ManualClock, forgets: boolean) {
    this.#world = world;
    this.#clock = clock;
    this.#forgets = forgets;
  }

  charge(request: RequestId, amount: number, reply: Reply<Charged>): void {
    const approved = this.#approved + amount <= BUDGET;
    if (approved && !this.#forgets) this.#approved += amount;
    const at = this.#clock.now() + this.#world.between(1, 50) * MS;
    this.#flight.sendAt(at, [reply, { kind: "payments.charged", request, approved }]);
  }

  nextTime(): Timestamp | undefined {
    return this.#flight.nextTime();
  }

  advance(now: Timestamp): void {
    for (const [reply, answer] of this.#flight.due(now)) {
      if (!reply.trySendAsWorker(answer).ok) throw new Error("the held bus takes it");
    }
  }
}

function shops(rng: Rng, forgets: boolean): void {
  const scenario = Scenario.withRng(rng, 1_000 * MS);
  const bank = new Bank(rng.split(), scenario.clock, forgets);
  const group = new Group<number>("shops");
  group.check("paid within the budget", (views) => {
    const paid = [...views.values()].reduce((sum, paid) => sum + paid, 0);
    return paid <= BUDGET ? undefined : `${paid} paid`;
  });
  const shared = protocol();
  const nodes = Array.from({ length: rng.between(2, 3) }, (_, i) =>
    Node.ofProtocol(`shop ${i}`, shared, {
      state: empty,
      services: { gateway: bank },
      session: 1,
      clock: scenario.clock,
    }).publish(group, (s) => s.payments.paid.reduce((sum, paid) => sum + paid, 0)),
  );
  const cart = nodes[0]!.mount(rootPath(shopRoot).child(cartSlot));

  const swarm = new Swarm(rng, [
    ["deliver", 3],
    ["add", 2],
    ["checkout", 1],
  ] as const);
  while (rng.more()) {
    const shop = nodes[rng.below(nodes.length)]!;
    switch (swarm.pick(rng)) {
      case "deliver":
        scenario.step(nodes, bank);
        break;
      case "add":
        shop.dispatch(cart, { kind: "cart.add", item: "tea", price: rng.between(1, 90) });
        break;
      case "checkout":
        shop.dispatch(cart, { kind: "cart.checkout" });
        break;
    }
  }
  const stop = scenario.runUntil(nodes, bank, { steps: 1_000, until: () => false });
  assert.equal(stop, "quiet");
  for (const node of nodes) {
    assert(node.state.payments.pending.isEmpty(), `${node.name}: a charge never answered`);
  }
}

check((rng) => shops(rng, false));
const found = search({}, (rng) => shops(rng, true));
assert(found !== undefined, "the planted bug is found");
assert.equal(found.key, 'group shops: invariant "paid within the budget"');
assert(found.choices.length < found.original);
```

<!-- snippet: check-with -->
```ts
import assert from "node:assert/strict";
import { ManualClock, rootPath } from "causet";
import { approveUpTo, cartSlot, empty, protocol, shopRoot } from "causet/guide";
import { Node, search } from "causet/test";

/** A shop takes one payment, then restarts from what it keeps. */
function payThenRestart(keeps: boolean): void {
  const services = () => ({ gateway: approveUpTo(100) });
  // The invariant's memory: what was paid at its last step.
  let before = 0;
  const shop = Node.ofProtocol("shop", protocol(), {
    state: empty,
    services: services(),
    session: 1,
    clock: new ManualClock(1_000),
  }).checkWith("paid only by answers, never forgotten", (s, step) => {
    const paid = s.payments.paid.reduce((sum, p) => sum + p, 0);
    const was = before;
    before = paid;
    let ok: boolean;
    switch (step.step) {
      // A fixture may start with payments made.
      case "added":
        ok = true;
        break;
      case "settled":
        ok = step.kind === "payments.charged" ? paid >= was : paid === was;
        break;
      case "restored":
        ok = paid === was;
        break;
    }
    return ok ? undefined : `paid ${was}, then ${paid}`;
  });
  const cart = shop.mount(rootPath(shopRoot).child(cartSlot));
  shop.dispatch(cart, { kind: "cart.add", item: "tea", price: 4 });
  shop.dispatch(cart, { kind: "cart.checkout" });
  shop.deliverNext();
  const kept = keeps ? shop.state : empty;
  shop.restart({ state: kept, services: services(), session: 2 });
}

payThenRestart(true);
const found = search({}, () => payThenRestart(false));
assert(found !== undefined, "the forgotten payment is found");
assert.equal(found.key, 'node shop: invariant "paid only by answers, never forgotten"');
```

<!-- snippet: group-steps -->
```ts
import assert from "node:assert/strict";
import { ManualClock, rootPath } from "causet";
import {
  approveUpTo,
  cartSlot,
  empty,
  protocol,
  type ShopServices,
  type ShopState,
  shopRoot,
} from "causet/guide";
import { Group, Node, search } from "causet/test";

/**
 * Shop a is paid 4 and closes; shop b restarts, then is paid `price`.
 * Returns the steps the group's check ran at.
 */
function twoShops(price: number): string[] {
  const group = new Group<number>("shops");
  const steps: string[] = [];
  // The check's memory: each shop's paid total, kept after the shop has gone.
  const last = new Map<string, number>();
  group.check("paid within 10, gone shops included", (views, step) => {
    steps.push(step.step === "added" ? "added" : `${step.node} ${step.step}`);
    for (const [node, paid] of views) last.set(node, paid);
    const paid = [...last.values()].reduce((sum, p) => sum + p, 0);
    return paid <= 10 ? undefined : `${paid} paid`;
  });
  const shared = protocol();
  const clock = new ManualClock(1_000);
  const services = () => ({ gateway: approveUpTo(100) });
  const open = (name: string) =>
    Node.ofProtocol(name, shared, {
      state: empty,
      services: services(),
      session: 1,
      clock,
    }).publish(group, (s) => s.payments.paid.reduce((sum, p) => sum + p, 0));
  const cart = shared.resolveOrThrow(rootPath(shopRoot).child(cartSlot));
  const pay = (shop: Node<ShopState, ShopServices>, price: number) => {
    shop.dispatch(cart, { kind: "cart.add", item: "tea", price });
    shop.dispatch(cart, { kind: "cart.checkout" });
    shop.deliverNext();
  };
  const a = open("a");
  const b = open("b");
  pay(a, 4);
  // A closed node's view leaves its groups, and no check runs.
  a.close();
  b.restart({ state: b.state, services: services(), session: 2 });
  pay(b, price);
  return steps;
}

const steps = twoShops(5);
assert.deepEqual(steps.slice(0, 4), ["added", "a published", "b published", "a settled"]);
assert.deepEqual(steps.slice(6), ["b restarted", "b settled", "b settled", "b settled"]);
const found = search({}, () => void twoShops(7));
assert(found !== undefined, "a's 4 is remembered");
assert.equal(found.key, 'group shops: invariant "paid within 10, gone shops included"');
```

<!-- snippet: choose-order -->
```ts
import assert from "node:assert/strict";
import { rootPath } from "causet";
import { approveUpTo, cartSlot, empty, protocol, shopRoot } from "causet/guide";
import { type Chooser, Node, noWorld, Scenario } from "causet/test";

const scenario = new Scenario(1, 1_000);
const shared = protocol();
const nodes = [0, 1].map((i) =>
  Node.ofProtocol(`shop ${i}`, shared, {
    state: empty,
    services: { gateway: approveUpTo(100) },
    session: 1,
    clock: scenario.clock,
  }),
);
const cart = nodes[0]!.mount(rootPath(shopRoot).child(cartSlot));
for (const [shop, price] of [
  [0, 4],
  [0, 5],
  [1, 6],
] as const) {
  nodes[shop]!.dispatch(cart, { kind: "cart.add", item: "tea", price });
  nodes[shop]!.dispatch(cart, { kind: "cart.checkout" });
}
scenario.note("test: three checkouts, every answer held");
const pending = scenario.pending(nodes, noWorld);
assert(pending.startsWith("at 1000:\n  shop 0: 2 held, next timer none\n"));

// Any held Event of any node, chosen by the scenario's generator.
const any: Chooser = (held, rng) => rng.below(held.length);
while (scenario.stepWith(nodes, noWorld, any) !== undefined) {}
// Shop 1 first, then shop 0's second answer before its first.
assert.deepEqual(nodes[0]!.state.payments.paid, [5, 4]);
assert.equal(
  scenario.report(2),
  "scenario seed 1 failed after 4 steps; the last 2:\n     3. shop 0: deliver payments.charged to /payments\n     4. shop 0: deliver payments.charged to /payments",
);
assert.deepEqual(scenario.log.slice(0, 2), [
  "test: three checkouts, every answer held",
  "shop 1: deliver payments.charged to /payments",
]);
```

<!-- snippet: queue-order -->
```ts
import assert from "node:assert/strict";
import { rootPath } from "causet";
import { approveUpTo, cartSlot, empty, protocol, shopRoot } from "causet/guide";
import { type Chooser, Node, nextInQueueOrder, noWorld, Scenario } from "causet/test";

/**
 * Any node that holds something, chosen by the generator; within it, the
 * Event its bus would run next.
 */
const anyNode: Chooser = (held, rng) => {
  const node = held[rng.below(held.length)]!.node;
  const first = held.findIndex((c) => c.node === node);
  const own = held.filter((c) => c.node === node).map((c) => c.event);
  return first + nextInQueueOrder(own)!;
};

for (let seed = 0; seed < 20; seed++) {
  const scenario = new Scenario(seed, 1_000);
  const shared = protocol();
  const nodes = [0, 1].map((i) =>
    Node.ofProtocol(`shop ${i}`, shared, {
      state: empty,
      services: { gateway: approveUpTo(100) },
      session: 1,
      clock: scenario.clock,
    }),
  );
  const cart = nodes[0]!.mount(rootPath(shopRoot).child(cartSlot));
  for (const [shop, price] of [
    [0, 4],
    [0, 5],
    [1, 6],
  ] as const) {
    nodes[shop]!.dispatch(cart, { kind: "cart.add", item: "tea", price });
    nodes[shop]!.dispatch(cart, { kind: "cart.checkout" });
  }
  while (scenario.stepWith(nodes, noWorld, anyNode) !== undefined) {}
  // Whichever shop goes first, each settles its own answers in order.
  assert.deepEqual(nodes[0]!.state.payments.paid, [4, 5]);
}
```

<!-- snippet: mid-workflow -->
```ts
import assert from "node:assert/strict";
import { child, ManualClock, RequestId, rootPath } from "causet";
import {
  charged,
  empty,
  type Gateway,
  payments,
  paymentsSlot,
  protocol,
  type ShopState,
  shopRoot,
} from "causet/guide";
import { Node } from "causet/test";

/** A gateway that takes a charge and answers only when the test says. */
const silent: Gateway = { charge() {} };

// As if a checkout of 30 had run: its Effect, execution 7, made the request,
// and the charge is with the gateway.
const request = new RequestId(1, 7, 0);
const state: ShopState = {
  ...empty,
  orders: 1,
  payments: { ...empty.payments, pending: empty.payments.pending.add(request, 30) },
};
const shop = Node.ofProtocol("shop", protocol(), {
  state,
  services: { gateway: silent },
  session: 1,
  clock: new ManualClock(1_000),
});
const found = shop.tryMount(rootPath(shopRoot).child(paymentsSlot));
assert(found.ok, "mounted");
const refunds = child<ShopState>()("refunds", payments);
assert(!shop.tryMount(rootPath(shopRoot).child(refunds)).ok);

// The Reply that Effect would have handed the gateway. The gateway answers
// twice, from what stands in for its worker thread.
const reply = shop.sink.replyFor(found.mount, charged, 7);
assert(reply !== undefined, "payments adapts Charged");
for (let i = 0; i < 2; i++) {
  assert(reply.trySendAsWorker({ kind: "payments.charged", request, approved: true }).ok);
}
const [first, second] = shop.held();
assert.deepEqual([first!.answers, first!.lane, first!.path], [7, "worker", "/payments"]);
assert.equal(shop.inspect(second!.id, charged)?.approved, true);
// The second answer is lost on the way; the first settles the charge.
assert(shop.discard(second!.id));
shop.deliver(first!.id);
assert.deepEqual(shop.state.payments.paid, [30]);
assert(shop.held().length === 0 && shop.state.payments.pending.isEmpty());
```

<!-- snippet: held-bus -->
```ts
import assert from "node:assert/strict";
import { rootPath, Store } from "causet";
import { approveUpTo, cartSlot, charged, empty, protocol, shopRoot } from "causet/guide";
import { heldBus } from "causet/hosting";

const shared = protocol();
const { inbox, held } = heldBus(shared, { workerCapacity: 64, session: 1 });
const services = { gateway: approveUpTo(100) };
const store = Store.createOrThrow(shared, { state: empty, services, inbox });
const cart = shared.resolveOrThrow(rootPath(shopRoot).child(cartSlot));
for (const price of [4, 200]) {
  store.dispatchOrThrow(cart, { kind: "cart.add", item: "tea", price });
  store.dispatchOrThrow(cart, { kind: "cart.checkout" });
}
// Both answers are held: a drain finds nothing to run.
assert.deepEqual(store.drainEvents(16), { ok: true, delivered: 0 });
const [approved, declined] = held.list();
assert.equal(held.inspect(declined!.id, charged)?.approved, false);
assert(held.discard(declined!.id));
assert(held.release(approved!.id).ok);
assert.deepEqual(store.drainEvents(16), { ok: true, delivered: 1 });
assert.deepEqual(store.state.payments.paid, [4]);
// The declined charge's answer was lost: it is still pending.
assert.equal(store.state.payments.pending.size, 1);
```

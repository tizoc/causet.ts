// Nodes and scenarios on the guide's shop (the Rust port's causet-test
// tests/harness.rs, as the OCaml port has it): the invariant checks run on
// the starting State and between root inputs, a failure names the node and
// the root input after which it was found, and a scenario reports its seed
// and its last steps.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approveUpTo,
  cartSlot,
  charged,
  empty,
  paymentsSlot,
  protocol,
  type ShopServices,
  type ShopState,
  shopRoot,
} from "../../src/guide/shop.ts";
import type { HeldEvent } from "../../src/hosting/index.ts";
import { ManualClock, rootPath, timerFired } from "../../src/index.ts";
import { BugLog } from "../../src/observers/index.ts";
import { Node, noWorld, Scenario } from "../../src/test/index.ts";
import { fails } from "./support.ts";

function shopWith(state: ShopState, limit: number): Node<ShopState, ShopServices> {
  return Node.ofProtocol("shop", protocol(), {
    state,
    services: { gateway: approveUpTo(100) },
    session: 1,
    clock: new ManualClock(1_000),
  }).check("paid within limit", (s) => {
    const over = s.payments.paid.find((p) => p > limit);
    return over === undefined ? undefined : `paid ${over} over ${limit}`;
  });
}

const paymentsPath = rootPath(shopRoot).child(paymentsSlot);
const cartPath = rootPath(shopRoot).child(cartSlot);

function only(held: readonly HeldEvent[]): HeldEvent {
  assert.equal(held.length, 1, "one held Event");
  return held[0] as HeldEvent;
}

test("a broken invariant is reported after the root input that broke it, not later", () => {
  const message = fails(() => {
    const shop = shopWith(empty, 5);
    const payments = shop.mount(paymentsPath);
    shop.dispatch(payments, { kind: "payments.charge", amount: 3 }); // 1
    shop.deliver(only(shop.held()).id); // 2
    shop.dispatch(payments, { kind: "payments.charge", amount: 7 }); // 3: approved, nothing paid yet
    shop.deliver(only(shop.held()).id); // 4: paid
  });
  assert.ok(
    message.includes('node shop, after root input 4: invariant "paid within limit": paid 7 over 5'),
    message,
  );
});

test("a starting State is checked when the check is added", () => {
  const state: ShopState = { ...empty, payments: { ...empty.payments, paid: [9] } };
  const message = fails(() => shopWith(state, 5));
  assert.ok(
    message.includes(
      'node shop, before any root input: invariant "paid within limit": paid 9 over 5',
    ),
    message,
  );
});

// A world's advance runs to completion before the scenario goes on: an
// async one would send its Events after the step that was to run them.
test("a world whose advance returns a promise stops the scenario", async () => {
  const shop = shopWith(empty, 100);
  let rejected = 0;
  const onUnhandled = (): void => {
    rejected++;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const world = {
      nextTime: () => 5_000,
      advance: async () => {
        await null;
        throw new Error("too late");
      },
    };
    const scenario = new Scenario(7, 1_000);
    assert.throws(
      () => scenario.runUntil([shop], world, { steps: 3, until: () => false }),
      /a world's advance returned a promise/,
    );
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(rejected, 0, "its rejection is observed");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a scenario reports its seed and last steps", () => {
  const shop = shopWith(empty, 100);
  const cart = shop.mount(cartPath);
  shop.dispatch(cart, { kind: "cart.add", item: "tea", price: 4 });
  shop.dispatch(cart, { kind: "cart.checkout" });
  const scenario = new Scenario(42, 1_000);
  assert.equal(scenario.runUntil([shop], noWorld, { steps: 10, until: () => false }), "quiet");
  assert.equal(scenario.seed, 42);
  assert.equal(
    scenario.report(5),
    "scenario seed 42 failed after 1 steps:\n     1. shop: deliver payments.charged to /payments",
  );
  for (let i = 0; i < 30; i++) scenario.note(`step ${i}`);
  const report = scenario.report(2);
  assert.ok(report.startsWith("scenario seed 42 failed after 31 steps; the last 2:"), report);
  assert.ok(report.endsWith("    30. step 28\n    31. step 29"), report);
});

// Rust checks that a Scenario's report on drop does not swallow the panic.
// Nothing is dropped here, so a live scenario simply lets the error pass.
test("a scenario alive in a failing test lets the failure through", () => {
  const message = fails(() => {
    const scenario = new Scenario(3, 1_000);
    assert.ok(scenario);
    throw new Error("a failed check");
  });
  assert.ok(message.includes("a failed check"), message);
});

// Rust's `#[track_caller]` and OCaml's `?pos`: the place a violation is
// reported at is the test's line that added the check, not the harness's.
test("an invariant's reports name the line that added it", () => {
  const log = new BugLog();
  const shop = Node.ofProtocol("shop", protocol(), {
    state: empty,
    services: { gateway: approveUpTo(100) },
    session: 1,
    clock: new ManualClock(1_000),
  }).check("no orders", (s) => (s.orders === 0 ? undefined : "an order"));
  shop.store.addObserver(log);
  const cart = shop.mount(cartPath);
  shop.dispatch(cart, { kind: "cart.add", item: "tea", price: 4 });
  fails(() => shop.dispatch(cart, { kind: "cart.checkout" }));
  const report = log.reports[0];
  assert.ok(report?.file.endsWith("testlib/harness.test.ts"), report?.file);
});

test("held Events are inspected, delivered by type, in queue order, or discarded", () => {
  const shop = shopWith(empty, 100);
  const payments = shop.mount(paymentsPath);
  shop.dispatch(payments, { kind: "payments.charge", amount: 3 });
  shop.dispatch(payments, { kind: "payments.charge", amount: 500 });
  shop.dispatch(payments, { kind: "payments.charge", amount: 4 });
  const [first, second, third] = shop.held() as [HeldEvent, HeldEvent, HeldEvent];
  assert.equal(shop.inspect(second.id, charged)?.approved, false);
  assert.equal(shop.inspect(second.id, timerFired), undefined, "another Event type");
  // The declined one, chosen by what it says.
  assert.ok(shop.deliverWhere(charged, (c) => !c.approved));
  assert.ok(!shop.deliverWhere(charged, (c) => !c.approved), "none is left");
  assert.deepEqual(shop.state.payments.declined, [500]);
  // Then the one the bus would run next: the oldest of the Store lane.
  assert.equal(shop.deliverNext()?.id, first.id);
  assert.ok(shop.discard(third.id), "lost");
  assert.ok(!shop.discard(third.id), "lost once");
  assert.equal(shop.deliverNext(), undefined);
  assert.deepEqual(shop.state.payments.paid, [3]);
});

test("a chooser picks among every node's held Events", () => {
  const a = shopWith(empty, 100);
  const b = shopWith(empty, 100);
  for (const shop of [a, b]) {
    shop.dispatch(shop.mount(paymentsPath), { kind: "payments.charge", amount: 1 });
  }
  const scenario = new Scenario(0, 1_000);
  const seen: string[] = [];
  const step = scenario.stepWith([a, b], noWorld, (candidates) => {
    seen.push(...candidates.map((c) => `${c.node}:${c.event.kind}`));
    return 99; // past the end: the last
  });
  assert.deepEqual(seen, ["0:payments.charged", "1:payments.charged"]);
  assert.equal(step?.kind, "delivered");
  assert.equal(step?.kind === "delivered" ? step.node : -1, 1);
  assert.deepEqual([a.state.payments.paid, b.state.payments.paid], [[], [1]]);
  assert.deepEqual(scenario.log, ["shop: deliver payments.charged to /payments"]);
});

test("a scenario stops at its time limit, and says what is left", () => {
  const shop = shopWith(empty, 100);
  const scenario = new Scenario(0, 1_000);
  let at: number | undefined = 5_000;
  const world = { nextTime: () => at, advance: () => (at = undefined) };
  assert.equal(
    scenario.runUntil([shop], world, { steps: 10, timeLimit: 2_000, until: () => false }),
    "timeLimit",
  );
  assert.equal(scenario.clock.now(), 1_000, "nothing past the limit was done");
  assert.equal(
    scenario.pending([shop], world),
    "at 1000:\n  shop: 0 held, next timer none\n  world: next 5000\n",
  );
  assert.equal(scenario.runUntil([shop], world, { steps: 10, until: () => false }), "quiet");
  assert.equal(scenario.clock.now(), 5_000);
  assert.deepEqual(scenario.log, ["advance to 5000: 0 timers fired"]);
});

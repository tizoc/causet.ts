// The ports agree: the guide's shop, run through the same scenarios as the
// Rust port's conformance example, makes the same executions in the same
// order, with the same identities, times, causes, ordinals and depths, the
// same refusals and the same final State. `conformance/shop.txt` is that
// example's output, which the OCaml port checks too. Root guards, slot
// guards and their order decide alike: `conformance/guards.txt` is the
// output of the Rust port's conformance_guards example, on the tree of
// `support/guarded.ts`. Facts are computed at the same moments, from the same
// State, and an Action a port sends to a child takes the same place:
// `conformance/facts.txt` is the output of the Rust port's conformance_facts
// example, on the tree of `support/told.ts`. And messages print alike:
// `conformance/messages.txt` is the output of the Rust port's
// conformance_messages example.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { debugValue } from "../src/debug.ts";
import {
  cartAction,
  cartOutput,
  charged,
  open,
  paymentsAction,
  paymentsEffect,
  type Shop,
  shopAction,
} from "../src/guide/shop.ts";
import { eventBus } from "../src/hosting/index.ts";
import { formatInstance } from "../src/ids.ts";
import {
  Debug,
  type DispatchResult,
  ManualClock,
  type Message,
  message,
  Pending,
  Registry,
  RequestId,
  rootPath,
  Store,
} from "../src/index.ts";
import { causalExecutionId } from "../src/meta.ts";
import { type Execution, type Origin, type SentFrom, TraceLog } from "../src/observers/index.ts";
import { timerFired } from "../src/timer.ts";
import {
  type AppServices,
  type AppState,
  app,
  appServices,
  bumped,
  emptyApp,
  type LeafAction,
  type MidState,
  mayAdd,
  midLeaf,
  midMayForward,
  midPath,
  otherLeaf,
  otherMayAdd,
  otherSlot,
  spareNever,
  sparePath,
} from "./support/guarded.ts";
import * as told from "./support/told.ts";

function origin(o: Origin | undefined): string {
  if (o === undefined) return "-";
  return `${o.causal}/${formatInstance(o.component)}/${o.emissionOrdinal}/${o.loweringOrdinal}`;
}

function sent(s: SentFrom): string {
  switch (s.kind) {
    case "root":
      return "root";
    case "effect":
      return `effect ${s.at}`;
    case "queued":
      return `queued ${origin(s.origin)}`;
    case "inline":
      return `inline ${s.at}`;
  }
}

const category = { action: "Action", effect: "Effect", event: "Event" } as const;

function printTrace(lines: string[], name: string, shop: Shop, log: TraceLog): void {
  lines.push(`scenario ${name}`);
  for (const e of log.entries) {
    lines.push(
      `exec ${e.id} time ${e.time} ${category[e.category]} ${e.path} ${e.kind} causal ${e.causal} origin ${origin(e.origin)} answers ${e.answers ?? "-"} depth ${e.depth}`,
    );
  }
  for (const r of log.refusals) {
    lines.push(`refused ${r.path} ${r.kind} ${sent(r.sent)} by ${r.by} at ${r.time}`);
  }
  for (const i of log.inline) lines.push(`inline ${i.path} ${i.kind} within ${i.within}`);
  const s = shop.store.state;
  const ints = (l: readonly number[]): string => `[${l.join(", ")}]`;
  const strings = (l: readonly string[]): string =>
    `[${l.map((x) => JSON.stringify(x)).join(", ")}]`;
  lines.push(
    `state paid ${ints(s.payments.paid)} declined ${ints(s.payments.declined)} pending ${s.payments.pending.size} orders ${s.orders} cart ${strings(s.cart.items)} ${s.cart.total}`,
  );
}

function openTraced(): { shop: Shop; log: TraceLog } {
  const shop = open({ clock: new ManualClock(1_000) });
  const log = new TraceLog();
  shop.store.addObserver(log);
  return { shop, log };
}

function add(shop: Shop, item: string, price: number): void {
  shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item, price });
}

function checkout(shop: Shop): void {
  shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
}

function drain(shop: Shop, n: number): void {
  const r = shop.store.drainEvents(n);
  assert.ok(r.ok);
}

function traces(): string {
  const lines: string[] = [];
  {
    // One order, paid.
    const { shop, log } = openTraced();
    add(shop, "tea", 4);
    checkout(shop);
    drain(shop, 16);
    printTrace(lines, "one-order", shop, log);
  }
  {
    // Two orders before any answer, one declined; an empty checkout refused.
    const { shop, log } = openTraced();
    add(shop, "tea", 4);
    add(shop, "pot", 60);
    checkout(shop);
    checkout(shop);
    add(shop, "kettle", 150);
    checkout(shop);
    drain(shop, 1);
    add(shop, "cup", 3);
    drain(shop, 16);
    printTrace(lines, "declined-and-refused", shop, log);
  }
  return `${lines.join("\n")}\n`;
}

test("the shop runs as in the Rust port", () => {
  const expected = readFileSync(new URL("conformance/shop.txt", import.meta.url), "utf8");
  assert.deepEqual(traces().split("\n"), expected.split("\n"));
});

// A leaf's total, or `-` once dropped.
const leafTotal = (m: MidState): string => (m.leaf === undefined ? "-" : String(m.leaf.total));

// The inline calls a Mid made, or `-` for none.
const calls = (m: MidState): string => (m.outcomes.length === 0 ? "-" : m.outcomes.join(" "));

function guardsTrace(): string {
  const registry = new Registry<AppState, AppServices>();
  registry.root(app);
  registry.admit(midPath(), midMayForward);
  registry.admit(midLeaf(), mayAdd);
  registry.admit(otherLeaf(), otherMayAdd);
  registry.admit(sparePath(), spareNever);
  const protocol = registry.freezeOrThrow();
  const { sink, inbox } = eventBus(protocol, { workerCapacity: 16 });
  const state: AppState = { ...emptyApp, blocked: [5], otherBlocked: [7], limit: 1_000 };
  const store = Store.createOrThrow(protocol, {
    state,
    services: appServices,
    inbox,
    clock: new ManualClock(1_000),
  });
  const log = new TraceLog();
  store.addObserver(log);
  const root = protocol.resolveOrThrow(rootPath(app));
  const mid = protocol.resolveOrThrow(midPath());
  const other = protocol.resolveOrThrow(rootPath(app).child(otherSlot));
  const leaf = protocol.resolveOrThrow(midLeaf());
  const otherLeafMount = protocol.resolveOrThrow(otherLeaf());

  const outcomes: string[] = [];
  const run = (r: DispatchResult): void => {
    assert.ok(r.ok, "the dispatch ran");
    outcomes.push(r.outcome);
  };
  const add = (n: number): LeafAction => ({ kind: "leaf.add", n });
  // Every route into /mid/leaf, blocked and admitted.
  for (const n of [5, 1]) {
    run(store.dispatchTo(leaf, add(n)));
    run(store.dispatchTo(leaf, { kind: "leaf.again", n }));
    run(store.dispatchTo(mid, { kind: "mid.send", action: add(n) }));
    assert.ok(sink.trySendTo(leaf, bumped, { kind: "leaf.bumped", n }).ok);
    assert.ok(store.drainEvents(16).ok);
    run(store.dispatchTo(leaf, { kind: "leaf.ask", n }));
    run(store.dispatchTo(leaf, { kind: "leaf.echo", n }));
  }
  // Forwarded: checked where it entered, by the root guard on /mid, from
  // outside and on the root's own inline calls.
  run(store.dispatchTo(mid, { kind: "mid.forward", action: add(5) }));
  for (const n of [5, 2]) {
    run(
      store.dispatchTo(root, { kind: "app.mid", action: { kind: "mid.forward", action: add(n) } }),
    );
  }
  // The root's changes so far, seen by the root guard on its inline call.
  run(store.dispatchTo(root, { kind: "app.block_then_forward", n: 4 }));
  // The root's inline calls check in the queued order: the root guard
  // (131, blocked and ending in 31), the slot guard (1031, ending in 31 and
  // 1000 or more), the component's own check (1000), and availability
  // before all of them (/spare).
  run(store.dispatchTo(root, { kind: "app.block", n: 131 }));
  for (const n of [131, 1031, 1000]) {
    run(
      store.dispatchTo(root, { kind: "app.mid", action: { kind: "mid.forward", action: add(n) } }),
    );
  }
  run(
    store.dispatchTo(root, { kind: "app.spare", action: { kind: "mid.forward", action: add(5) } }),
  );
  // Inline into /other/leaf, from /other: its root guard does not run; the
  // slot guard and the leaf's own check do.
  for (const n of [7, 13, 100]) {
    run(store.dispatchTo(other, { kind: "mid.forward", action: add(n) }));
  }
  // The other mount's own root guard.
  run(store.dispatchTo(otherLeafMount, add(7)));
  // Order: the slot guard before the leaf's own check (113), the root
  // guard before both (150, 13, once blocked).
  for (const n of [150, 13]) run(store.dispatchTo(root, { kind: "app.block", n }));
  for (const n of [113, 150, 13]) run(store.dispatchTo(leaf, add(n)));
  const totals = `mid ${leafTotal(store.state.mid)} other ${leafTotal(store.state.other)}`;
  // Absent first, from outside, queued and inline.
  run(store.dispatchTo(mid, { kind: "mid.drop_leaf" }));
  run(store.dispatchTo(leaf, add(13)));
  run(store.dispatchTo(mid, { kind: "mid.send", action: add(113) }));
  run(store.dispatchTo(other, { kind: "mid.drop_leaf" }));
  run(store.dispatchTo(other, { kind: "mid.forward", action: add(113) }));

  const lines = ["scenario root-guards", `outcomes ${outcomes.join(" ")}`];
  for (const e of log.entries) {
    lines.push(
      `exec ${e.id} time ${e.time} ${category[e.category]} ${e.path} ${e.kind} causal ${e.causal} origin ${origin(e.origin)} answers ${e.answers ?? "-"} depth ${e.depth}`,
    );
  }
  for (const r of log.refusals) {
    lines.push(`refused ${r.path} ${r.kind} ${sent(r.sent)} by ${r.by} at ${r.time}`);
  }
  for (const i of log.inline) {
    const skipped = i.rootGuardSkipped ? " root-guard-skipped" : "";
    lines.push(`inline ${i.path} ${i.kind} within ${i.within}${skipped}`);
  }
  const s = store.state;
  lines.push(`totals before the drops ${totals}`);
  lines.push(`state mid ${leafTotal(s.mid)} other ${leafTotal(s.other)}`);
  lines.push(`calls mid ${calls(s.mid)}`);
  lines.push(`calls other ${calls(s.other)}`);
  return `${lines.join("\n")}\n`;
}

test("root guards decide as in the Rust port", () => {
  const expected = readFileSync(new URL("conformance/guards.txt", import.meta.url), "utf8");
  assert.deepEqual(guardsTrace().split("\n"), expected.split("\n"));
});

function factsTrace(): string {
  const { keep, lines, take } = told;
  lines.length = 0;
  const start = (e: Execution): void => {
    lines.push(
      `exec ${e.meta.id} time ${e.meta.time} ${category[e.category]} ${e.path} ${e.kind} causal ${causalExecutionId(e.meta)} origin ${origin(e.meta.origin)} answers ${e.answers ?? "-"} depth ${e.meta.depth}`,
    );
  };
  const finish = (e: Execution): void => void lines.push(`finish ${e.meta.id}`);
  const settled = (e: Execution): void => void lines.push(`settled ${e.meta.id}`);

  const registry = new Registry<told.AppState, undefined>();
  registry.root(told.app);
  const historyPath = rootPath(told.app).child(told.historySlot);
  registry.admit(historyPath, (_root, _state, { n }) => n !== 15);
  const protocol = registry.freezeOrThrow();
  const { sink, inbox } = eventBus(protocol, { workerCapacity: 16 });
  // Moves on by one at each reading, so the trace tells every reading apart.
  let ticks = 1_000;
  const clock = {
    now: () => {
      ticks += 1;
      return ticks;
    },
  };
  const state = told.emptyApp;
  const store = Store.createOrThrow(protocol, { state, services: undefined, inbox, clock });
  store.addObserver({
    actionStart: start,
    actionFinish: finish,
    actionSettled: settled,
    effectStart: start,
    effectFinish: finish,
    eventStart: start,
    eventFinish: finish,
    eventSettled: settled,
    actionRefused: (r) =>
      void lines.push(`refused ${r.path} ${r.kind} ${sent(r.sent)} by ${r.by} at ${r.time}`),
    inlineAction: (i) => void lines.push(`inline ${i.path} ${i.kind} within ${i.within}`),
    facts: (i) =>
      void lines.push(
        `facts ${i.path} ${formatInstance(i.instance)} for ${i.at} Told ${debugValue(i.facts)}`,
      ),
  });
  const app = protocol.resolveOrThrow(rootPath(told.app));
  const worker = protocol.resolveOrThrow(rootPath(told.app).child(told.workerSlot));
  const history = protocol.resolveOrThrow(historyPath);
  const spare = protocol.resolveOrThrow(rootPath(told.app).child(told.spareSlot));
  const drain = (): void => assert.ok(store.drainEvents(16).ok);

  lines.push("scenario facts");
  // From outside, admitted and refused by each check: none are computed for
  // a refused Action.
  store.dispatchOrThrow(worker, take(1));
  store.dispatchOrThrow(worker, take(13));
  for (const n of [14, 15, 2]) store.dispatchOrThrow(history, keep(n));
  store.dispatchOrThrow(spare, keep(3));
  // The worker's own queue, its Output straight to a sibling, and its
  // Effect's child; then its answer, straight to the worker's part.
  store.dispatchOrThrow(worker, { kind: "worker.spread", n: 20 });
  drain();
  // Queued by the parent.
  store.dispatchOrThrow(app, { kind: "app.send", n: 30 });
  // Inline, two levels deep, with Outputs lowered inside the calls.
  store.dispatchOrThrow(app, { kind: "app.call", n: 40 });
  drain();
  store.dispatchOrThrow(worker, { kind: "worker.call_part", n: 60 });
  // An Event no Effect asked for.
  assert.ok(sink.trySendTo(worker, told.answered, { kind: "worker.answered", n: 70 }).ok);
  drain();

  const s = store.state;
  const ints = (l: readonly number[]): string => `[${l.join(", ")}]`;
  lines.push(
    `state limit ${s.limit} taken ${ints(s.worker.taken)} part ${ints(s.worker.part)} history ${ints(s.history)}`,
  );
  return `${lines.join("\n")}\n`;
}

test("facts are computed as in the Rust port", () => {
  const expected = readFileSync(new URL("conformance/facts.txt", import.meta.url), "utf8");
  assert.deepEqual(factsTrace().split("\n"), expected.split("\n"));
});

test("the shop's messages print in Rust's Debug form", () => {
  assert.equal(
    cartAction.debug({ kind: "cart.add", item: "tea", price: 4 }),
    'Add { item: "tea", price: 4 }',
  );
  assert.equal(cartAction.debug({ kind: "cart.checkout" }), "Checkout");
  assert.equal(cartOutput.debug({ kind: "cart.checked_out", total: 4 }), "CheckedOut { total: 4 }");
  assert.equal(shopAction.debug({ kind: "shop.pay", total: 4 }), "Pay { total: 4 }");
  const request = new RequestId(1, 4, 0);
  const id = "RequestId { session: SessionId(1), execution: ExecutionId(4), index: 0 }";
  assert.equal(
    paymentsAction.debug({ kind: "payments.charge", amount: 4 }),
    "Charge { amount: 4 }",
  );
  assert.equal(
    paymentsAction.debug({ kind: "payments.settled", request, approved: true }),
    `Settled { request: ${id}, approved: true }`,
  );
  assert.equal(
    paymentsEffect.debug({ kind: "payments.charge", request, amount: 4 }),
    `Charge { request: ${id}, amount: 4 }`,
  );
  assert.equal(
    charged.debug({ kind: "payments.charged", request, approved: false }),
    `Charged { request: ${id}, approved: false }`,
  );
  assert.equal(
    timerFired.debug({ kind: "causet.timer_fired", request }),
    `TimerFired { request: ${id} }`,
  );
  // The payments' State, as Rust prints a `Pending<u64>`. Every string here
  // is what Rust's derived `Debug` prints for the same value.
  assert.equal(
    debugValue(Pending.empty<number>().add(request, 4)),
    `Pending { entries: {${id}: Entry { value: 4, deadline: None }} }`,
  );
});

// The Rust port's conformance_messages example, declared here: a kind given
// in full on a variant whose name it does not tell (`Clear`, `Cut`), names
// of more than one word, a nested message, and a struct of one kind.
type HeaterAction =
  | {
      readonly kind: "kettle.heater.warm";
      readonly maxSecs: number;
      readonly lastReading: number | undefined;
    }
  | { readonly kind: "kettle.heater.off" };
// A present `lastReading` is Rust's `Some(…)`, which its shape does not
// tell: Warm is printed by hand.
const heaterAction = message<HeaterAction>("kettle.heater", {
  fields: { "kettle.heater.warm": ["maxSecs"] },
  debug: (a) =>
    a.kind === "kettle.heater.warm"
      ? Debug.record("Warm", [
          ["max_secs", Debug.int(a.maxSecs)],
          ["last_reading", Debug.option(Debug.int, a.lastReading)],
        ])
      : Debug.variant("Cut", a),
});

type KettleAction =
  | {
      readonly kind: "kettle.switch_on";
      readonly targetCelsius: number;
      readonly keepWarm: boolean;
      readonly label: string;
    }
  | { readonly kind: "kettle.emptied" }
  | { readonly kind: "kettle.heater"; readonly heater: HeaterAction };
const kettleAction = message<KettleAction>("kettle.action", {
  levels: { "kettle.switch_on": "info" },
  fields: { "kettle.switch_on": ["targetCelsius", { field: "label", display: true }] },
  nested: { "kettle.heater": { field: "heater", message: heaterAction } },
  debugNames: { "kettle.emptied": "Clear" },
});

interface DryAlarm {
  readonly kind: "kettle.dry";
  readonly drySecs: number;
  readonly recentReadings: readonly number[];
}
const dryAlarm = message<DryAlarm>("kettle.alarm", {
  level: "warn",
  fields: { "kettle.dry": ["drySecs"] },
  debugNames: { "kettle.dry": "DryAlarm" },
});

function printed<T>(m: Message<T>, value: T): string {
  const fields = m
    .fields(value)
    .map(([name, v]) => ` ${name}=${v}`)
    .join("");
  return `${m.name} ${m.kind(value)} ${m.level(value)} ${m.debug(value)} |${fields}`;
}

test("messages print as in the Rust port", () => {
  const lines = [
    printed(kettleAction, {
      kind: "kettle.switch_on",
      targetCelsius: 100,
      keepWarm: true,
      label: 'green "tea"',
    }),
    printed(kettleAction, { kind: "kettle.emptied" }),
    printed(kettleAction, {
      kind: "kettle.heater",
      heater: { kind: "kettle.heater.warm", maxSecs: 90, lastReading: -4 },
    }),
    printed(kettleAction, {
      kind: "kettle.heater",
      heater: { kind: "kettle.heater.warm", maxSecs: 5, lastReading: undefined },
    }),
    printed(kettleAction, { kind: "kettle.heater", heater: { kind: "kettle.heater.off" } }),
    printed(dryAlarm, { kind: "kettle.dry", drySecs: 3, recentReadings: [21, -4] }),
  ];
  const expected = readFileSync(new URL("conformance/messages.txt", import.meta.url), "utf8");
  assert.deepEqual(lines, expected.trimEnd().split("\n"));
});

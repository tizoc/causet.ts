The causet guide's TypeScript examples for its observability page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: custom-observer -->
```ts
import assert from "node:assert/strict";
import { causalExecutionId } from "causet";
import { open } from "causet/guide";
import type { Execution, Observer } from "causet/observers";

/** One line per execution: its ID, the execution that caused it, its kind and where it ran. */
class Causes implements Observer {
  readonly lines: string[] = [];

  #line(e: Execution): void {
    this.lines.push(`${e.meta.id} <- ${causalExecutionId(e.meta)} ${e.kind} ${e.path}`);
  }

  actionStart(e: Execution): void {
    this.#line(e);
  }

  effectStart(e: Execution): void {
    this.#line(e);
  }

  eventStart(e: Execution): void {
    this.#line(e);
  }
}

const shop = open();
const causes = new Causes();
shop.store.addObserver(causes);
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
shop.store.drainEvents(16);
assert.deepEqual(causes.lines, [
  "1 <- 1 cart.add /cart",
  "2 <- 2 cart.checkout /cart",
  "3 <- 2 shop.pay /",
  "4 <- 3 payments.charge /payments",
  "5 <- 4 payments.charge /payments",
  "6 <- 6 payments.charged /payments",
  "7 <- 6 payments.settled /payments",
]);
```

<!-- snippet: why-chain -->
```ts
import assert from "node:assert/strict";
import { open } from "causet/guide";
import { TraceLog } from "causet/observers";

const shop = open();
const log = new TraceLog();
shop.store.addObserver(log);
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
shop.store.drainEvents(16);

// Why was the charge settled? Walk back from the last execution: an Event
// to the Effect it answers, anything else to its cause, up to a root input.
const byId = new Map(log.entries.map((e) => [e.id, e]));
const why: string[] = [];
let step = log.entries.at(-1);
while (step !== undefined) {
  why.push(step.kind);
  const back = step.answers ?? step.causal;
  step = back === step.id ? undefined : byId.get(back); // a root input ends it
}
assert.deepEqual(why, [
  "payments.settled",
  "payments.charged",
  "payments.charge",
  "payments.charge",
  "shop.pay",
  "cart.checkout",
]);
```

<!-- snippet: log-attributes -->
```ts
import assert from "node:assert/strict";
import { message } from "causet";

type WithdrawalAction =
  | { readonly kind: "withdrawal.withdraw"; readonly account: string; readonly amount: number }
  | { readonly kind: "withdrawal.cancel" };

const withdrawalAction = message<WithdrawalAction>("withdrawal.action", {
  level: "debug",
  // A withdrawal is logged at info, with its amount only: the account stays
  // out of the logs.
  levels: { "withdrawal.withdraw": "info" },
  fields: { "withdrawal.withdraw": ["amount"] },
});

const withdraw = { kind: "withdrawal.withdraw", account: "savings", amount: 30 } as const;
assert.equal(withdrawalAction.level(withdraw), "info");
assert.deepEqual(withdrawalAction.fields(withdraw), [["amount", "30"]]);
assert.equal(withdrawalAction.level({ kind: "withdrawal.cancel" }), "debug");
```

<!-- snippet: logger-and-stats -->
```ts
import assert from "node:assert/strict";
import { open } from "causet/guide";
import { Logger, MemorySink, Stats } from "causet/observers";

const shop = open();
// One record per execution, into a sink; here one that keeps them.
const logs = new MemorySink("debug");
shop.store.addObserver(new Logger({ sink: logs }));
// Counts and durations, by kind.
const stats = new Stats();
shop.store.addObserver(stats);
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
shop.store.drainEvents(16);

assert.equal(logs.records.length, 7);
const s = stats.snapshot();
assert.equal(s.actions.get("payments.action")?.get("payments.charge")?.calls(), 1);
assert.equal(s.events.get("payments.charged")?.get("payments.charged")?.calls(), 1);
```

<!-- snippet: invariant-orders -->
```ts
import assert from "node:assert/strict";
import { open } from "causet/guide";
import { BugLog } from "causet/observers";

const shop = open();
const bugs = new BugLog();
shop.store.addObserver(bugs);
// Every order the shop took is paid, declined or still pending.
shop.store.addInvariant("every order is accounted for", (state) => {
  const p = state.payments;
  const charges = p.paid.length + p.declined.length + p.pending.size;
  return charges === state.orders ? undefined : `orders ${state.orders}, charges ${charges}`;
});
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price: 4 });
shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
shop.store.drainEvents(16);
bugs.assertNone();

// A charge sent straight to payments, with no order behind it.
shop.store.dispatchOrThrow(shop.payments, { kind: "payments.charge", amount: 9 });
const [report] = bugs.reports;
assert.equal(report?.message, "orders 1, charges 2");
assert.deepEqual(report.place?.phase, { kind: "invariant", name: "every order is accounted for" });
assert.equal(report.place?.at, 8); // the root input that broke it

// The Store goes on, and the invariant is checked again after each root input.
shop.store.drainEvents(16);
assert.equal(bugs.reports.length, 2);
```

<!-- snippet: invariant-memory -->
```ts
import { open, type Shop, type ShopState } from "causet/guide";
import type { InvariantCheck } from "causet/invariants";
import { BugLog } from "causet/observers";

/**
 * No paid charge is ever forgotten. The checker remembers how many it has
 * seen, and reports each loss once, saying when it saw it.
 */
function neverForgets(): InvariantCheck<ShopState> {
  let seen = 0;
  return (state, step) => {
    const paid = state.payments.paid.length;
    const before = seen;
    seen = paid;
    if (paid >= before) return undefined;
    const when =
      step.step === "added"
        ? "when added"
        : step.step === "restored"
          ? "on restore"
          : `after ${step.kind}`;
    return `${before} paid, then ${paid} ${when}`;
  };
}

function buy(shop: Shop, price: number): void {
  shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price });
  shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
  shop.store.drainEvents(16);
}

const shop = open();
const bugs = new BugLog();
shop.store.addObserver(bugs);
shop.store.addInvariant("paid charges are kept", neverForgets());
buy(shop, 4);
buy(shop, 6);
bugs.assertNone();
```

<!-- snippet: invariant-readd -->
```ts
# import { type Shop, type ShopState } from "causet/guide";
# import type { InvariantCheck } from "causet/invariants";
# /**
#  * No paid charge is ever forgotten. The checker remembers how many it has
#  * seen, and reports each loss once, saying when it saw it.
#  */
# function neverForgets(): InvariantCheck<ShopState> {
#   let seen = 0;
#   return (state, step) => {
#     const paid = state.payments.paid.length;
#     const before = seen;
#     seen = paid;
#     if (paid >= before) return undefined;
#     const when =
#       step.step === "added"
#         ? "when added"
#         : step.step === "restored"
#           ? "on restore"
#           : `after ${step.kind}`;
#     return `${before} paid, then ${paid} ${when}`;
#   };
# }
#
# function buy(shop: Shop, price: number): void {
#   shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price });
#   shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
#   shop.store.drainEvents(16);
# }
#
import { Store } from "causet";
import { approveUpTo, open } from "causet/guide";
import { BugLog } from "causet/observers";

const shop = open();
const kept = neverForgets();
shop.store.addInvariant("paid charges are kept", kept);
buy(shop, 4);
const stale = shop.store.state;
buy(shop, 6);
shop.store.close();

// The Store is replaced, and its successor, on the same Protocol, starts
// from a stale snapshot, taken before the second charge was paid. The same
// checker, added again, still remembers.
const services = { gateway: approveUpTo(100) };
const { store } = Store.open(shop.store.protocol, { state: stale, services });
const bugs = new BugLog();
store.addObserver(bugs);
store.addInvariant("paid charges are kept", kept);
bugs.assertMessages(["2 paid, then 1 when added"]);
```

<!-- snippet: invariant-restart -->
```ts
# import { type Shop, type ShopState } from "causet/guide";
# import type { InvariantCheck } from "causet/invariants";
# /**
#  * No paid charge is ever forgotten. The checker remembers how many it has
#  * seen, and reports each loss once, saying when it saw it.
#  */
# function neverForgets(): InvariantCheck<ShopState> {
#   let seen = 0;
#   return (state, step) => {
#     const paid = state.payments.paid.length;
#     const before = seen;
#     seen = paid;
#     if (paid >= before) return undefined;
#     const when =
#       step.step === "added"
#         ? "when added"
#         : step.step === "restored"
#           ? "on restore"
#           : `after ${step.kind}`;
#     return `${before} paid, then ${paid} ${when}`;
#   };
# }
#
# function buy(shop: Shop, price: number): void {
#   shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price });
#   shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
#   shop.store.drainEvents(16);
# }
#
import { Store } from "causet";
import { approveUpTo, open } from "causet/guide";
import { BugLog } from "causet/observers";

const shop = open();
shop.store.addInvariant("paid charges are kept", neverForgets());
buy(shop, 4);
// State is immutable: the State as it is now is a snapshot.
const stale = shop.store.state;
buy(shop, 6);

// The Store is replaced, and its successor starts from a snapshot: here a
// stale one, taken before the second charge was paid. The invariants move
// across with what they remember.
const invariants = shop.store.takeInvariants();
shop.store.close();
const services = { gateway: approveUpTo(100) };
const { store } = Store.open(shop.store.protocol, { state: stale, services });
const bugs = new BugLog();
store.addObserver(bugs);
store.restoreInvariants(invariants);
bugs.assertMessages(["2 paid, then 1 on restore"]);
```

<!-- snippet: report-dedupe -->
```ts
import assert from "node:assert/strict";
import { makeReport, PayloadBuilder, Pipeline, type Report, recordToJson } from "causet-reporting";

/** A declined charge, as an error report deduplicated by its reason. */
function declined(amount: number, reason: string): Report {
  const { payload, dedupeKey } = PayloadBuilder.create("charge_declined")
    .uint("amount", amount)
    .string("reason", reason)
    .finishWithDedupeKey(`charge_declined:${reason}`);
  return makeReport("error", "payments", payload, dedupeKey);
}

const pipeline = new Pipeline();
// Times are milliseconds of the Store's clock, so a test chooses them.
const first = pipeline.acceptReport(1_000, declined(30, "insufficient_funds"));
const again = pipeline.acceptReport(1_200, declined(45, "insufficient_funds"));
const other = pipeline.acceptReport(1_300, declined(10, "card_expired"));
assert.ok(first.record !== undefined && other.record !== undefined);
assert.equal(again.record, undefined); // the same error, within the dedupe window
assert.deepEqual([pipeline.stats.accepted, pipeline.stats.droppedDeduped], [2, 1]);

// One JSON line, ready to dump or send. Its run ID varies from run to run.
const line = recordToJson(first.record).replace(/"run_id":"\w+"/, '"run_id":"…"');
assert.equal(
  line,
  '{"id":1,"timestamp_ms":1000,"kind":"error","source":"payments","payload":{"run_id":"…","event":"charge_declined","amount":30,"reason":"insufficient_funds"}}',
);
```

<!-- snippet: report-aggregate -->
```ts
import assert from "node:assert/strict";
import {
  defaultConfig,
  makeReport,
  PayloadBuilder,
  Pipeline,
  recordToJson,
} from "causet-reporting";

const pipeline = new Pipeline({
  ...defaultConfig,
  metrics: [
    {
      source: "shop",
      event: "checkout",
      // Aggregated only: no checkout report goes out on its own.
      sampleRate: 0,
      aggregate: {
        windowMs: 60_000,
        fields: ["took_ms"],
        groupBy: ["ok"],
        maxGroups: 4,
        samples: 16,
      },
    },
  ],
});
const checkouts = [
  [120, true],
  [80, true],
  [95, true],
  [300, false],
] as const;
for (const [at, [tookMs, ok]] of checkouts.entries()) {
  const payload = PayloadBuilder.create("checkout").uint("took_ms", tookMs).bool("ok", ok).finish();
  const outcome = pipeline.acceptReport(1_000 + at, makeReport("metric", "shop", payload));
  assert.equal(outcome.record, undefined);
}

// When the minute is up, one report sums it up.
const [aggregate, ...more] = pipeline.flushAggregates(61_000);
assert.ok(aggregate !== undefined && more.length === 0);
const record = pipeline.acceptAggregateReport(61_000, aggregate);
assert.ok(record !== undefined);
const line = recordToJson(record).replace(/"run_id":"\w+"/, '"run_id":"…"');
assert.equal(
  line,
  '{"id":1,"timestamp_ms":61000,"kind":"metric","source":"pipeline","payload":{"run_id":"…","event":"metric_aggregate","window_ms":60000,"window_start_ms":1000,"metric":{"source":"shop","event":"checkout"},"fields":{"took_ms":{"count":4,"min":80,"max":300,"avg":148.75,"p50":95,"p95":300,"samples":[120,80,95,300]}},"groups":{"ok":{"false":1,"true":3}}}}',
);
```

<!-- snippet: report-service -->
```ts
import { component, message } from "causet";
import { makeReport, PayloadBuilder, type Pipeline, type ReportRecord } from "causet-reporting";

/** The reporting Service: the pipeline, and where its records go. */
interface Reporting {
  readonly pipeline: Pipeline;
  readonly delivered: ReportRecord[];
}

type OrdersAction = { readonly kind: "orders.fail"; readonly order: number };
const ordersAction = message<OrdersAction>("orders.action");

/** What went wrong, as data: the reducer describes it, the Service builds the report. */
type OrdersReport = { readonly kind: "orders.failed"; readonly order: number };
const ordersReport = message<OrdersReport>("orders.report");

const orders = component<number, Reporting>()({
  name: "orders",
  actions: ordersAction,
  effects: ordersReport,
  reduce(ctx, { order }) {
    ctx.update((failed) => failed + 1);
    ctx.emitEffect({ kind: "orders.failed", order });
  },
  handle(ctx, { order }, meta) {
    const payload = PayloadBuilder.create("order_failed").uint("order", order).finish();
    const report = makeReport("error", "orders", payload);
    // Stamped with the execution's time, in milliseconds, never the system clock.
    const { pipeline, delivered } = ctx.service;
    const outcome = pipeline.acceptReport(Math.floor(meta.time / 1_000_000), report);
    if (outcome.record !== undefined) delivered.push(outcome.record);
  },
});
```

<!-- snippet: report-service-run -->
```ts
# import { component, message } from "causet";
# import { makeReport, PayloadBuilder, type ReportRecord } from "causet-reporting";
# /** The reporting Service: the pipeline, and where its records go. */
# interface Reporting {
#   readonly pipeline: Pipeline;
#   readonly delivered: ReportRecord[];
# }
#
# type OrdersAction = { readonly kind: "orders.fail"; readonly order: number };
# const ordersAction = message<OrdersAction>("orders.action");
#
# /** What went wrong, as data: the reducer describes it, the Service builds the report. */
# type OrdersReport = { readonly kind: "orders.failed"; readonly order: number };
# const ordersReport = message<OrdersReport>("orders.report");
#
# const orders = component<number, Reporting>()({
#   name: "orders",
#   actions: ordersAction,
#   effects: ordersReport,
#   reduce(ctx, { order }) {
#     ctx.update((failed) => failed + 1);
#     ctx.emitEffect({ kind: "orders.failed", order });
#   },
#   handle(ctx, { order }, meta) {
#     const payload = PayloadBuilder.create("order_failed").uint("order", order).finish();
#     const report = makeReport("error", "orders", payload);
#     // Stamped with the execution's time, in milliseconds, never the system clock.
#     const { pipeline, delivered } = ctx.service;
#     const outcome = pipeline.acceptReport(Math.floor(meta.time / 1_000_000), report);
#     if (outcome.record !== undefined) delivered.push(outcome.record);
#   },
# });
#
import assert from "node:assert/strict";
import { ManualClock, rootPath, Store } from "causet";
import { Pipeline } from "causet-reporting";

const reporting: Reporting = { pipeline: new Pipeline(), delivered: [] };
const clock = new ManualClock(5_000_000_000);
const { store } = Store.startOrThrow(orders, { state: 0, services: reporting, clock });
const m = store.mountOrThrow(rootPath(orders));
store.dispatchOrThrow(m, { kind: "orders.fail", order: 7 });

const [record, ...more] = store.services.delivered;
assert.equal(more.length, 0);
assert.equal(record?.timestampMs, 5_000);
```

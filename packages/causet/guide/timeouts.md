The causet guide's TypeScript examples for its timeouts page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: host-driven-timer -->
```ts
import assert from "node:assert/strict";
import { systemClock, Timer } from "causet";

const clock = systemClock();
const { timer, control } = Timer.driven(clock);
// Put `timer` in Services. After each root input, arm the host's wakeup for
// the next deadline: nanoseconds on the timer's clock, as milliseconds, at
// most what setTimeout can wait. Waking early, the host finds nothing due.
const waitMs = (deadline: number): number =>
  Math.min(2 ** 31 - 1, Math.max(0, (deadline - clock.now()) / 1e6));
const next = control.nextDeadline();
// When the host wakes, publish due Events, then drain the Store as usual:
control.fireDue();
assert.equal(next, undefined);
assert.equal(waitMs(clock.now() + 30 * 86_400e9), 2 ** 31 - 1);
timer.stop();
```

<!-- snippet: quotes -->
```ts
import {
  type Ctx,
  component,
  message,
  type Pending,
  type Reply,
  type RequestId,
  type Timer,
  timerFired,
} from "causet";

/** How long to wait for an answer, in nanoseconds, and how many times to ask. */
const quoteTimeout = 100_000_000;
const quoteAttempts = 2;

/** A supplier's answer. */
type Quoted = {
  readonly kind: "quote.answer";
  readonly request: RequestId;
  readonly price: number;
};
const quoted = message<Quoted>("quote.answer");

/** Anything that can quote a price and answer later, through the reply. */
interface Supplier {
  ask(request: RequestId, item: string, reply: Reply<Quoted>): void;
}

interface QuoteServices {
  readonly supplier: Supplier;
  readonly timer: Timer;
}

/** What an answer needs: the item asked about, and which attempt this is. */
interface Attempt {
  readonly item: string;
  readonly attempt: number;
}

interface QuoteState {
  readonly waiting: Pending<Attempt>;
  readonly prices: ReadonlyArray<readonly [string, number]>;
  readonly gaveUp: readonly string[];
  /** Answers and timers for requests no longer pending. */
  readonly stale: number;
}

type QuoteAction =
  | { readonly kind: "quote.ask"; readonly item: string }
  | { readonly kind: "quote.answered"; readonly request: RequestId; readonly price: number }
  | { readonly kind: "quote.timed_out"; readonly request: RequestId };
const quoteAction = message<QuoteAction>("quote.action");

type QuoteEffect =
  /** Sends the request to the supplier. */
  | { readonly kind: "quote.send"; readonly request: RequestId; readonly item: string }
  /** Arms a timer pinned to the same request. */
  | { readonly kind: "quote.arm"; readonly request: RequestId };
const quoteEffect = message<QuoteEffect>("quote.effect");

type QuoteCtx = Ctx<QuoteState, QuoteServices, QuoteAction, QuoteEffect, never>;

// Every attempt is a new request: an answer to an earlier one is stale.
function askAgain(ctx: QuoteCtx, item: string, attempt: number): void {
  const request = ctx.newRequest();
  ctx.update((s) => ({ ...s, waiting: s.waiting.add(request, { item, attempt }) }));
  ctx.emitEffect({ kind: "quote.send", request, item });
  ctx.emitEffect({ kind: "quote.arm", request });
}

const quotes = component<QuoteState, QuoteServices>()({
  name: "quotes",
  actions: quoteAction,
  effects: quoteEffect,
  reduce(ctx, action) {
    const s = ctx.state;
    switch (action.kind) {
      case "quote.ask":
        askAgain(ctx, action.item, 1);
        break;
      case "quote.answered": {
        const taken = s.waiting.take(action.request);
        if (taken === undefined) {
          // Too late: it timed out, and was asked again.
          ctx.set({ ...s, stale: s.stale + 1 });
          break;
        }
        const [{ item }, waiting] = taken;
        ctx.set({ ...s, waiting, prices: [...s.prices, [item, action.price]] });
        break;
      }
      case "quote.timed_out": {
        const taken = s.waiting.take(action.request);
        if (taken === undefined) {
          // Answered in time: the timer is stale.
          ctx.set({ ...s, stale: s.stale + 1 });
          break;
        }
        const [{ item, attempt }, waiting] = taken;
        if (attempt < quoteAttempts) {
          ctx.set({ ...s, waiting });
          askAgain(ctx, item, attempt + 1);
        } else {
          ctx.set({ ...s, waiting, gaveUp: [...s.gaveUp, item] });
        }
        break;
      }
    }
  },
  handle(ctx, effect) {
    switch (effect.kind) {
      case "quote.send":
        ctx.service.supplier.ask(effect.request, effect.item, ctx.reply(quoted));
        break;
      case "quote.arm":
        ctx.service.timer.after(quoteTimeout, ctx.reply(timerFired), effect.request);
        break;
    }
  },
  register(r) {
    r.event(quoted, ({ request, price }, port) => {
      port.emitAction({ kind: "quote.answered", request, price });
    });
    r.event(timerFired, (fired, port) => {
      port.emitAction({ kind: "quote.timed_out", request: fired.request });
    });
  },
});
```

<!-- snippet: quotes-timeout -->
```ts
# import { type Ctx, component, message, type Reply, type RequestId } from "causet";
# /** How long to wait for an answer, in nanoseconds, and how many times to ask. */
# const quoteTimeout = 100_000_000;
# const quoteAttempts = 2;
#
# /** A supplier's answer. */
# type Quoted = {
#   readonly kind: "quote.answer";
#   readonly request: RequestId;
#   readonly price: number;
# };
# const quoted = message<Quoted>("quote.answer");
#
# /** Anything that can quote a price and answer later, through the reply. */
# interface Supplier {
#   ask(request: RequestId, item: string, reply: Reply<Quoted>): void;
# }
#
# interface QuoteServices {
#   readonly supplier: Supplier;
#   readonly timer: Timer;
# }
#
# /** What an answer needs: the item asked about, and which attempt this is. */
# interface Attempt {
#   readonly item: string;
#   readonly attempt: number;
# }
#
# interface QuoteState {
#   readonly waiting: Pending<Attempt>;
#   readonly prices: ReadonlyArray<readonly [string, number]>;
#   readonly gaveUp: readonly string[];
#   /** Answers and timers for requests no longer pending. */
#   readonly stale: number;
# }
#
# type QuoteAction =
#   | { readonly kind: "quote.ask"; readonly item: string }
#   | { readonly kind: "quote.answered"; readonly request: RequestId; readonly price: number }
#   | { readonly kind: "quote.timed_out"; readonly request: RequestId };
# const quoteAction = message<QuoteAction>("quote.action");
#
# type QuoteEffect =
#   /** Sends the request to the supplier. */
#   | { readonly kind: "quote.send"; readonly request: RequestId; readonly item: string }
#   /** Arms a timer pinned to the same request. */
#   | { readonly kind: "quote.arm"; readonly request: RequestId };
# const quoteEffect = message<QuoteEffect>("quote.effect");
#
# type QuoteCtx = Ctx<QuoteState, QuoteServices, QuoteAction, QuoteEffect, never>;
#
# // Every attempt is a new request: an answer to an earlier one is stale.
# function askAgain(ctx: QuoteCtx, item: string, attempt: number): void {
#   const request = ctx.newRequest();
#   ctx.update((s) => ({ ...s, waiting: s.waiting.add(request, { item, attempt }) }));
#   ctx.emitEffect({ kind: "quote.send", request, item });
#   ctx.emitEffect({ kind: "quote.arm", request });
# }
#
# const quotes = component<QuoteState, QuoteServices>()({
#   name: "quotes",
#   actions: quoteAction,
#   effects: quoteEffect,
#   reduce(ctx, action) {
#     const s = ctx.state;
#     switch (action.kind) {
#       case "quote.ask":
#         askAgain(ctx, action.item, 1);
#         break;
#       case "quote.answered": {
#         const taken = s.waiting.take(action.request);
#         if (taken === undefined) {
#           // Too late: it timed out, and was asked again.
#           ctx.set({ ...s, stale: s.stale + 1 });
#           break;
#         }
#         const [{ item }, waiting] = taken;
#         ctx.set({ ...s, waiting, prices: [...s.prices, [item, action.price]] });
#         break;
#       }
#       case "quote.timed_out": {
#         const taken = s.waiting.take(action.request);
#         if (taken === undefined) {
#           // Answered in time: the timer is stale.
#           ctx.set({ ...s, stale: s.stale + 1 });
#           break;
#         }
#         const [{ item, attempt }, waiting] = taken;
#         if (attempt < quoteAttempts) {
#           ctx.set({ ...s, waiting });
#           askAgain(ctx, item, attempt + 1);
#         } else {
#           ctx.set({ ...s, waiting, gaveUp: [...s.gaveUp, item] });
#         }
#         break;
#       }
#     }
#   },
#   handle(ctx, effect) {
#     switch (effect.kind) {
#       case "quote.send":
#         ctx.service.supplier.ask(effect.request, effect.item, ctx.reply(quoted));
#         break;
#       case "quote.arm":
#         ctx.service.timer.after(quoteTimeout, ctx.reply(timerFired), effect.request);
#         break;
#     }
#   },
#   register(r) {
#     r.event(quoted, ({ request, price }, port) => {
#       port.emitAction({ kind: "quote.answered", request, price });
#     });
#     r.event(timerFired, (fired, port) => {
#       port.emitAction({ kind: "quote.timed_out", request: fired.request });
#     });
#   },
# });
#
import assert from "node:assert/strict";
import { ManualClock, Pending, rootPath, Timer, timerFired } from "causet";
import { Node } from "causet/test";

const ms = 1_000_000;

// Answers at once. A test node holds every Event until the test delivers it,
// so the test decides when the answer arrives.
const atOnce: Supplier = {
  ask(request, _item, reply) {
    const sent = reply.trySendAsWorker({ kind: "quote.answer", request, price: 7 });
    if (!sent.ok) throw new Error("held");
  },
};

const clock = new ManualClock(1_000 * ms);
const { timer, control } = Timer.simulated(clock);
const state: QuoteState = { waiting: Pending.empty(), prices: [], gaveUp: [], stale: 0 };
const node = Node.create("quotes", quotes, {
  state,
  services: { supplier: atOnce, timer },
  session: 1,
  clock,
}).withTimer(control);
const m = node.mount(rootPath(quotes));

node.dispatch(m, { kind: "quote.ask", item: "tea" });
assert.equal(node.nextDeadline(), 1_100 * ms);

// 100 ms pass before the answer is delivered: the timer fires first.
clock.advance(100 * ms);
assert.equal(node.fireTimers(), 1);
assert.ok(node.deliverWhere(timerFired, () => true));
// It asked again, as a new request with a timer of its own.
assert.deepEqual(
  node.state.waiting.values().map((a) => a.attempt),
  [2],
);
assert.equal(node.nextDeadline(), 1_200 * ms);

// The first answer arrives late, and is stale. The second is taken.
node.deliverNext();
assert.equal(node.state.stale, 1);
node.deliverNext();
assert.deepEqual(node.state.prices, [["tea", 7]]);

// The second timer fires after its answer, and finds nothing.
clock.advance(100 * ms);
assert.equal(node.fireTimers(), 1);
node.deliverNext();
assert.equal(node.state.stale, 2);
assert.ok(node.state.waiting.isEmpty());
```

<!-- snippet: pending-stale -->
```ts
import assert from "node:assert/strict";
import { Pending, RequestId } from "causet";

// Request IDs as a reducer's `ctx.newRequest()` makes them.
const request = (index: number) => new RequestId(1, 1, index);
const stale = (pending: Pending<string>, r: RequestId) => pending.take(r) === undefined;

// The first of the answer and the timer takes the request; the second is stale.
let pending = Pending.empty<string>().add(request(0), "tea");
const [value, rest] = pending.take(request(0)) ?? assert.fail("tea is pending");
assert.equal(value, "tea");
pending = rest;
assert.ok(stale(pending, request(0)));

// Cancelled: its answer, when it comes, is stale.
pending = pending.add(request(1), "coffee").cancel(request(1));
assert.ok(stale(pending, request(1)));

// Order 7 ended: so did every request made for it.
pending = pending
  .add(request(2), "order 7")
  .add(request(3), "order 8")
  .retain((_, work) => work !== "order 7");
assert.ok(stale(pending, request(2)));

// A new search replaces the one in flight.
pending = pending.add(request(4), "first search").clear().add(request(5), "second search");
assert.ok(stale(pending, request(4)));
assert.equal(pending.size, 1);
```

<!-- snippet: lookups -->
```ts
import {
  component,
  message,
  type Pending,
  type Reply,
  type RequestId,
  type Timer,
  type Timestamp,
  timerFired,
} from "causet";

const ms = 1_000_000;

/** The directory's answer. */
type Listing = {
  readonly kind: "lookup.answer";
  readonly request: RequestId;
  readonly number: number;
};
const listing = message<Listing>("lookup.answer");

/** Anything that can look a name up and answer later, through the reply. */
interface Directory {
  find(request: RequestId, name: string, reply: Reply<Listing>): void;
}

interface LookupServices {
  readonly directory: Directory;
  readonly timer: Timer;
}

interface LookupState {
  /** Each lookup's name, until its deadline. */
  readonly lookups: Pending<string>;
  /** The one timer armed: its own request, and the deadline it is for. */
  readonly armed: { readonly timer: RequestId; readonly at: Timestamp } | undefined;
  readonly found: ReadonlyArray<readonly [string, number]>;
  readonly expired: readonly string[];
}

type LookupAction =
  | { readonly kind: "lookup.find"; readonly name: string; readonly waitMs: number }
  | { readonly kind: "lookup.answered"; readonly request: RequestId; readonly number: number }
  | { readonly kind: "lookup.sweep"; readonly timer: RequestId };
const lookupAction = message<LookupAction>("lookup.action");

type LookupEffect =
  | { readonly kind: "lookup.ask"; readonly request: RequestId; readonly name: string }
  /** Arms the one timer, `delay` nanoseconds from now. */
  | { readonly kind: "lookup.arm"; readonly timer: RequestId; readonly delay: number };
const lookupEffect = message<LookupEffect>("lookup.effect");

const lookups = component<LookupState, LookupServices>()({
  name: "lookups",
  actions: lookupAction,
  effects: lookupEffect,
  reduce(ctx, action, meta) {
    const now = meta.time;
    let ask: LookupEffect | undefined;
    switch (action.kind) {
      case "lookup.find": {
        const request = ctx.newRequest();
        const deadline = now + action.waitMs * ms;
        ctx.update((s) => ({ ...s, lookups: s.lookups.add(request, action.name, deadline) }));
        ask = { kind: "lookup.ask", request, name: action.name };
        break;
      }
      case "lookup.answered": {
        const s = ctx.state;
        // Stale once expired: the deadline came first.
        const taken = s.lookups.take(action.request);
        if (taken !== undefined) {
          const [name, lookups] = taken;
          ctx.set({ ...s, lookups, found: [...s.found, [name, action.number]] });
        }
        break;
      }
      case "lookup.sweep": {
        const s = ctx.state;
        // A timer replaced by an earlier one is stale.
        if (s.armed?.timer.equals(action.timer)) {
          const [due, lookups] = s.lookups.expire(now);
          const expired = [...s.expired, ...due.map(([, name]) => name)];
          ctx.set({ ...s, lookups, armed: undefined, expired });
        }
        break;
      }
    }
    // One timer, for the earliest deadline: armed when none is, or when a
    // deadline comes before the one it is armed for.
    const s = ctx.state;
    const at = s.lookups.nextDeadline();
    let arm: LookupEffect | undefined;
    if (at !== undefined && (s.armed === undefined || at < s.armed.at)) {
      const timer = ctx.newRequest();
      ctx.set({ ...s, armed: { timer, at } });
      arm = { kind: "lookup.arm", timer, delay: Math.max(0, at - now) };
    }
    if (ask !== undefined) ctx.emitEffect(ask);
    if (arm !== undefined) ctx.emitEffect(arm);
  },
  handle(ctx, effect) {
    switch (effect.kind) {
      case "lookup.ask":
        ctx.service.directory.find(effect.request, effect.name, ctx.reply(listing));
        break;
      case "lookup.arm":
        ctx.service.timer.after(effect.delay, ctx.reply(timerFired), effect.timer);
        break;
    }
  },
  register(r) {
    r.event(listing, ({ request, number }, port) => {
      port.emitAction({ kind: "lookup.answered", request, number });
    });
    r.event(timerFired, (fired, port) => {
      port.emitAction({ kind: "lookup.sweep", timer: fired.request });
    });
  },
});
```

<!-- snippet: lookups-run -->
```ts
# import { component, message, type Reply, type RequestId, type Timestamp } from "causet";
# const ms = 1_000_000;
#
# /** The directory's answer. */
# type Listing = {
#   readonly kind: "lookup.answer";
#   readonly request: RequestId;
#   readonly number: number;
# };
# const listing = message<Listing>("lookup.answer");
#
# /** Anything that can look a name up and answer later, through the reply. */
# interface Directory {
#   find(request: RequestId, name: string, reply: Reply<Listing>): void;
# }
#
# interface LookupServices {
#   readonly directory: Directory;
#   readonly timer: Timer;
# }
#
# interface LookupState {
#   /** Each lookup's name, until its deadline. */
#   readonly lookups: Pending<string>;
#   /** The one timer armed: its own request, and the deadline it is for. */
#   readonly armed: { readonly timer: RequestId; readonly at: Timestamp } | undefined;
#   readonly found: ReadonlyArray<readonly [string, number]>;
#   readonly expired: readonly string[];
# }
#
# type LookupAction =
#   | { readonly kind: "lookup.find"; readonly name: string; readonly waitMs: number }
#   | { readonly kind: "lookup.answered"; readonly request: RequestId; readonly number: number }
#   | { readonly kind: "lookup.sweep"; readonly timer: RequestId };
# const lookupAction = message<LookupAction>("lookup.action");
#
# type LookupEffect =
#   | { readonly kind: "lookup.ask"; readonly request: RequestId; readonly name: string }
#   /** Arms the one timer, `delay` nanoseconds from now. */
#   | { readonly kind: "lookup.arm"; readonly timer: RequestId; readonly delay: number };
# const lookupEffect = message<LookupEffect>("lookup.effect");
#
# const lookups = component<LookupState, LookupServices>()({
#   name: "lookups",
#   actions: lookupAction,
#   effects: lookupEffect,
#   reduce(ctx, action, meta) {
#     const now = meta.time;
#     let ask: LookupEffect | undefined;
#     switch (action.kind) {
#       case "lookup.find": {
#         const request = ctx.newRequest();
#         const deadline = now + action.waitMs * ms;
#         ctx.update((s) => ({ ...s, lookups: s.lookups.add(request, action.name, deadline) }));
#         ask = { kind: "lookup.ask", request, name: action.name };
#         break;
#       }
#       case "lookup.answered": {
#         const s = ctx.state;
#         // Stale once expired: the deadline came first.
#         const taken = s.lookups.take(action.request);
#         if (taken !== undefined) {
#           const [name, lookups] = taken;
#           ctx.set({ ...s, lookups, found: [...s.found, [name, action.number]] });
#         }
#         break;
#       }
#       case "lookup.sweep": {
#         const s = ctx.state;
#         // A timer replaced by an earlier one is stale.
#         if (s.armed?.timer.equals(action.timer)) {
#           const [due, lookups] = s.lookups.expire(now);
#           const expired = [...s.expired, ...due.map(([, name]) => name)];
#           ctx.set({ ...s, lookups, armed: undefined, expired });
#         }
#         break;
#       }
#     }
#     // One timer, for the earliest deadline: armed when none is, or when a
#     // deadline comes before the one it is armed for.
#     const s = ctx.state;
#     const at = s.lookups.nextDeadline();
#     let arm: LookupEffect | undefined;
#     if (at !== undefined && (s.armed === undefined || at < s.armed.at)) {
#       const timer = ctx.newRequest();
#       ctx.set({ ...s, armed: { timer, at } });
#       arm = { kind: "lookup.arm", timer, delay: Math.max(0, at - now) };
#     }
#     if (ask !== undefined) ctx.emitEffect(ask);
#     if (arm !== undefined) ctx.emitEffect(arm);
#   },
#   handle(ctx, effect) {
#     switch (effect.kind) {
#       case "lookup.ask":
#         ctx.service.directory.find(effect.request, effect.name, ctx.reply(listing));
#         break;
#       case "lookup.arm":
#         ctx.service.timer.after(effect.delay, ctx.reply(timerFired), effect.timer);
#         break;
#     }
#   },
#   register(r) {
#     r.event(listing, ({ request, number }, port) => {
#       port.emitAction({ kind: "lookup.answered", request, number });
#     });
#     r.event(timerFired, (fired, port) => {
#       port.emitAction({ kind: "lookup.sweep", timer: fired.request });
#     });
#   },
# });
#
import assert from "node:assert/strict";
import { ManualClock, Pending, rootPath, Timer, timerFired } from "causet";
import { Node } from "causet/test";

// Answers at once; the test node holds the answers.
const atOnce: Directory = {
  find(request, name, reply) {
    const sent = reply.trySendAsWorker({ kind: "lookup.answer", request, number: name.length });
    if (!sent.ok) throw new Error("held");
  },
};

const clock = new ManualClock(1_000 * ms);
const { timer, control } = Timer.simulated(clock);
const state: LookupState = { lookups: Pending.empty(), armed: undefined, found: [], expired: [] };
const node = Node.create("lookups", lookups, {
  state,
  services: { directory: atOnce, timer },
  session: 1,
  clock,
}).withTimer(control);
const m = node.mount(rootPath(lookups));

node.dispatch(m, { kind: "lookup.find", name: "ada", waitMs: 300 });
assert.equal(node.nextDeadline(), 1_300 * ms);
// An earlier deadline: a new timer, and the first one is stale.
node.dispatch(m, { kind: "lookup.find", name: "bob", waitMs: 100 });
node.dispatch(m, { kind: "lookup.find", name: "cy", waitMs: 200 });
assert.equal(node.nextDeadline(), 1_100 * ms);

// Only cy's answer arrives in time.
const [ada, bob, cy] = node.held().map((e) => e.id) as [number, number, number];
node.deliver(cy);
assert.deepEqual(node.state.found, [["cy", 2]]);

// At 1,100 ms bob expires, and the timer is armed again, for ada.
clock.advance(100 * ms);
assert.equal(node.fireTimers(), 1);
assert.ok(node.deliverWhere(timerFired, () => true));
assert.deepEqual(node.state.expired, ["bob"]);
assert.equal(node.nextDeadline(), 1_300 * ms);

// At 1,300 ms two timers fire: the stale first one finds nothing.
clock.advance(200 * ms);
assert.equal(node.fireTimers(), 2);
while (node.deliverWhere(timerFired, () => true)) {}
assert.deepEqual(node.state.expired, ["bob", "ada"]);

// The answers for ada and bob arrive late, and are stale.
node.deliver(ada);
node.deliver(bob);
assert.deepEqual(node.state.found, [["cy", 2]]);
assert.ok(node.state.lookups.isEmpty());
```

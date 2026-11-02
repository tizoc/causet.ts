// One component tested on its own (the Rust port's tests/harness.rs, as the
// OCaml port has it). `Harness` drives its reducer with local State and
// records what it emits, with no Protocol or Store. The first tests run a
// child component's steps (Action, Effect, Output) in order; the later
// ones, child calls and requests; the last ones, one transition as a Store
// runs it.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cart } from "../src/guide/shop.ts";
import {
  child,
  component,
  Debug,
  type Emission,
  Harness,
  type Message,
  message,
  type Outcome,
  payloadAs,
  RequestId,
  type Timestamp,
} from "../src/index.ts";
import { downloader, emptyDownloader } from "./support/downloads.ts";

// An emission in the Rust port's Debug form.
function showEmissions<A, E, O>(
  am: Message<A>,
  em: Message<E>,
  om: Message<O>,
  list: readonly Emission<A, E, O>[],
): string {
  const show = (e: Emission<A, E, O>): string => {
    switch (e.kind) {
      case "action":
        return `Action(${am.debug(e.action)})`;
      case "effect":
        return `Effect(${em.debug(e.effect)})`;
      case "output":
        return `Output(${om.debug(e.output)})`;
      case "inlineChild":
        return `InlineChild(${e.call.slot}(${e.call.kind}))`;
      case "toChild":
        return `ToChild(${e.call.slot}(${e.call.kind}))`;
    }
  };
  return `[${list.map(show).join(", ")}]`;
}

// A child component's protocol.
type ChildAction =
  | { readonly kind: "child.first" }
  | { readonly kind: "child.last" }
  /** Emits First, Request, Completed, Last. */
  | { readonly kind: "child.emit_all" }
  /** Adds 1, checks the State, then emits First. */
  | { readonly kind: "child.mutate_then_emit" }
  /** Adds 1, then emits Completed while reading the State. */
  | { readonly kind: "child.emit_with_view" };

const childActions = message<ChildAction>("child.action");
const childEffects = message<{ readonly kind: "child.request" }>("child.effect");
const childOutputs = message<{ readonly kind: "child.completed" }>("child.output");

const childComponent = component<number>()({
  name: "child",
  actions: childActions,
  effects: childEffects,
  outputs: childOutputs,
  reduce(ctx, action) {
    switch (action.kind) {
      case "child.emit_all":
        ctx.emitAction({ kind: "child.first" });
        ctx.emitEffect({ kind: "child.request" });
        ctx.emitOutput({ kind: "child.completed" });
        ctx.emitAction({ kind: "child.last" });
        break;
      case "child.mutate_then_emit":
        ctx.update((n) => n + 1);
        assert.equal(ctx.state, 2, "the State should be 2");
        ctx.emitAction({ kind: "child.first" });
        break;
      case "child.emit_with_view":
        ctx.update((n) => n + 1);
        // The State stays readable while emitting.
        assert.equal(ctx.state, 2, "the view should be 2");
        ctx.emitOutput({ kind: "child.completed" });
        assert.equal(ctx.state, 2, "the view should still be 2");
        break;
      default:
        break;
    }
  },
  handle() {},
});

const showChild = (list: readonly Emission<ChildAction, unknown, unknown>[]): string =>
  showEmissions(
    childActions,
    childEffects as Message<unknown>,
    childOutputs as Message<unknown>,
    list,
  );

describe("steps", () => {
  test("recording emitter preserves one ordered stream", () => {
    const { emissions } = new Harness().reduce(childComponent, 0, { kind: "child.emit_all" });
    assert.equal(emissions.length, 4);
    assert.equal(
      showChild(emissions),
      "[Action(First), Effect(Request), Output(Completed), Action(Last)]",
    );
  });

  test("reducer context transitions from mutation to emission", () => {
    const { state, emissions } = new Harness().reduce(childComponent, 1, {
      kind: "child.mutate_then_emit",
    });
    assert.equal(state, 2);
    assert.equal(showChild(emissions), "[Action(First)]");
  });

  test("reducer context can emit with immutable state access", () => {
    const { emissions } = new Harness().reduce(childComponent, 1, { kind: "child.emit_with_view" });
    assert.equal(showChild(emissions), "[Output(Completed)]");
  });
});

// Child calls and requests under the harness.
interface ParentState {
  readonly kid: number;
  readonly requests: readonly RequestId[];
  readonly outcomes: readonly Outcome[];
}

type ParentAction = { readonly kind: "parent.go" } | { readonly kind: "parent.done" };
const parentActions = message<ParentAction>("parent.action");
const kidSlot = child<ParentState>()("kid", childComponent);

// Like the Rust one, it registers no child: under a Harness, child calls are
// recorded, never resolved.
const parent = component<ParentState>()({
  name: "parent",
  actions: parentActions,
  reduce(ctx, action) {
    if (action.kind !== "parent.go") return;
    const first = ctx.newRequest();
    ctx.update((s) => ({ ...s, requests: [...s.requests, first] }));
    const outcome = ctx.reduceChild(kidSlot, { kind: "child.first" });
    ctx.update((s) => ({ ...s, outcomes: [...s.outcomes, outcome] }));
    const second = ctx.newRequest();
    ctx.update((s) => ({ ...s, requests: [...s.requests, second] }));
    ctx.toChild(kidSlot, { kind: "child.last" });
    ctx.emitAction({ kind: "parent.done" });
  },
});

const emptyParent: ParentState = { kid: 0, requests: [], outcomes: [] };

describe("child calls and requests", () => {
  test("child calls are recorded in order, not run", () => {
    const { state, emissions } = new Harness().reduce(parent, emptyParent, { kind: "parent.go" });
    assert.equal(
      showEmissions(parentActions, childEffects, childOutputs, emissions),
      "[InlineChild(kid(child.first)), ToChild(kid(child.last)), Action(Done)]",
    );
    const [call] = emissions;
    assert.ok(call?.kind === "inlineChild", "an inline child call first");
    assert.deepEqual(payloadAs(call.call.payload, childActions), { kind: "child.first" });
    assert.deepEqual(state.outcomes, ["reduced"]);
    assert.equal(state.kid, 0, "the child is recorded, not run");
  });

  test("requests count per execution", () => {
    const h = new Harness();
    const first = h.reduce(parent, emptyParent, { kind: "parent.go" });
    const { state } = h.reduce(parent, first.state, { kind: "parent.go" });
    const ids = state.requests.map((r) => [r.execution, r.index] as const);
    assert.equal(ids[0]?.[1], 0, "first index");
    assert.equal(ids[1]?.[1], 1, "second index");
    assert.equal(ids[2]?.[1], 0, "a new execution restarts the counter");
    assert.notEqual(ids[0]?.[0], ids[2]?.[0], "distinct executions");
  });

  test("a component with effects and a service needs no store", () => {
    const h = new Harness();
    const { state, emissions } = h.reduce(downloader, emptyDownloader, {
      kind: "downloader.fetch",
      url: "alpha",
    });
    const [only] = emissions;
    assert.ok(emissions.length === 1 && only?.kind === "effect", "one Effect");
    const fetch = only.effect;
    assert.ok(fetch.kind === "downloader.effect.fetch", "a fetch Effect");
    assert.equal(fetch.url, "alpha");
    assert.equal(state.pending.find(([r]) => r.equals(fetch.request))?.[1], "alpha", "pending");
    assert.ok(h.isEnabled(downloader, state, { kind: "downloader.probe" }), "probe enabled");
    assert.ok(!h.isEnabled(downloader, state, { kind: "downloader.note", n: 0 }), "note 0 refused");
  });
});

// One transition as a Store runs it: admission at a chosen time, the new
// State, the ordered emissions, refusals as easy to test as successes.

// Pings at most once per 10 time units, each one a request.
interface PingerState {
  readonly last: Timestamp | undefined;
  readonly sent: readonly RequestId[];
}

type Send = { readonly kind: "pinger.send"; readonly request: RequestId };

const pinger = component<PingerState>()({
  name: "pinger",
  actions: message<{ readonly kind: "pinger.ping" }>("pinger.action"),
  effects: message<Send>("pinger.effect"),
  isEnabled: (state, _, now) => state.last === undefined || now >= state.last + 10,
  reduce(ctx, _, meta) {
    const request = ctx.newRequest();
    ctx.update((s) => ({ last: meta.time, sent: [...s.sent, request] }));
    ctx.emitEffect({ kind: "pinger.send", request });
  },
  handle() {},
});

const emptyPinger: PingerState = { last: undefined, sent: [] };
const ping = { kind: "pinger.ping" } as const;

describe("transitions", () => {
  test("a transition is stamped from the time given in the session given", () => {
    const h = new Harness({ session: 7 });
    h.at(1_000);
    const r = h.dispatch(pinger, emptyPinger, ping);
    assert.ok(r.ok, "admitted");
    const [only] = r.emissions;
    assert.ok(r.emissions.length === 1 && only?.kind === "effect", "one Send Effect");
    assert.ok(only.effect.request.equals(new RequestId(7, 1, 0)), `got ${only.effect.request}`);
    assert.equal(r.state.last, 1_000);
  });

  test("a refusal leaves state and time alone", () => {
    const h = new Harness();
    h.at(100);
    const first = h.dispatch(pinger, emptyPinger, ping);
    assert.ok(first.ok, "the first ping is admitted");
    const state = first.state;
    // Too soon: refused, and the refused attempt uses no time.
    h.at(105);
    assert.deepEqual(h.dispatch(pinger, state, ping), { ok: false, error: "disabled" });
    assert.deepEqual([state.last, state.sent.length, h.nextTime()], [100, 1, 105]);
    h.at(110);
    const third = h.dispatch(pinger, state, ping);
    assert.ok(third.ok, "the third ping is admitted");
    assert.equal(third.state.last, 110);
  });

  test("times never go back when the clock does", () => {
    const h = new Harness();
    const empty = { items: [], total: 0 };
    h.at(50);
    assert.deepEqual(h.dispatch(cart, empty, { kind: "cart.checkout" }), {
      ok: false,
      error: "disabled",
    });
    const added = h.dispatch(cart, empty, { kind: "cart.add", item: "tea", price: 4 });
    assert.ok(added.ok);
    assert.equal(h.nextTime(), 50);
    h.at(10);
    assert.equal(h.nextTime(), 50, "next after stepping back");
    assert.ok(h.dispatch(cart, added.state, { kind: "cart.checkout" }).ok);
  });
});

// Printers by hand, as the Rust port prints these values.
test("the Debug printers print as Rust does", () => {
  assert.equal(Debug.string('a "quoted"\n\ttab\\'), '"a \\"quoted\\"\\n\\ttab\\\\"');
  assert.equal(Debug.string("it's \u0001"), '"it\'s \\u{1}"');
  assert.equal(Debug.char("'"), "'\\''");
  assert.equal(Debug.float(4), "4.0");
  assert.equal(Debug.float(0.1), "0.1");
  assert.equal(Debug.float(1e21), "1e21");
  assert.equal(Debug.float(1e-7), "1e-7");
  assert.equal(Debug.option(Debug.int, 3), "Some(3)");
  assert.equal(Debug.option(Debug.int, undefined), "None");
  assert.equal(Debug.list(Debug.int, [1, 2]), "[1, 2]");
  assert.equal(Debug.tuple("Note", ["1"]), "Note(1)");
  assert.equal(Debug.record("Checkout", []), "Checkout");
  assert.equal(Debug.debugValue({ kind: "cart.checked_out", total: 4 }), "CheckedOut { total: 4 }");
  assert.equal(Debug.debugValue(new Map([["a", [1n]]])), '{"a": [1]}');
});

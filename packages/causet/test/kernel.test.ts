// The kernel's basics, as the OCaml port's test_kernel.ml checks them:
// admission, a reducer's State, inline and queued child calls, Outputs,
// request IDs and the order executions run in; and the order "change
// State, then emit", which this port, like OCaml's, checks as the reducer
// runs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  type Component,
  type Ctx,
  child,
  component,
  field,
  ManualClock,
  message,
  type Outcome,
  Registry,
  rootPath,
  Store,
} from "../src/index.ts";
import { type Observer, TraceLog } from "../src/observers/index.ts";

function storeOf<S, A, E, O>(
  state: S,
  comp: Component<S, undefined, A, E, O>,
  observers: Observer[] = [],
) {
  const registry = new Registry<S, undefined>();
  registry.root(comp);
  const proto = registry.freezeOrThrow();
  const { inbox } = eventBus(proto, { workerCapacity: 16, session: 1 });
  const store = Store.createOrThrow(proto, {
    state,
    services: undefined,
    inbox,
    clock: new ManualClock(1_000),
  });
  for (const o of observers) store.addObserver(o);
  return { proto, store, root: proto.resolveOrThrow(rootPath(comp)) };
}

// The README's counter: it refuses an addition past 100.
type CounterAction =
  | { readonly kind: "counter.add"; readonly n: number }
  | { readonly kind: "counter.reset" };
const counterActions = message<CounterAction>("counter.action");

const counter = component<number>()({
  name: "counter",
  actions: counterActions,
  isEnabled: (total, action) => action.kind !== "counter.add" || total + action.n <= 100,
  reduce(ctx, action) {
    if (action.kind === "counter.add") ctx.update((t) => t + action.n);
    else ctx.set(0);
  },
});

test("admission refuses and runs nothing", () => {
  const { store, root } = storeOf(0, counter);
  assert.deepEqual(store.dispatchTo(root, { kind: "counter.add", n: 60 }), {
    ok: true,
    outcome: "executed",
  });
  assert.deepEqual(store.dispatchTo(root, { kind: "counter.add", n: 60 }), {
    ok: true,
    outcome: "disabled",
  });
  assert.equal(store.state, 60);
  assert.equal(store.executions, 1);
});

// A parent with a kid: inline and queued calls, the kid's Output lowered to the parent.
type KidAction = { readonly kind: "kid.bump"; readonly n: number };
type KidOutput = { readonly kind: "kid.bumped"; readonly value: number };
const kidActions = message<KidAction>("kid.action");

const kid = component<number>()({
  name: "kid",
  actions: kidActions,
  outputs: message<KidOutput>("kid.output"),
  isEnabled: (_, action) => action.n > 0,
  reduce(ctx, action) {
    ctx.update((s) => s + action.n);
    ctx.emitOutput({ kind: "kid.bumped", value: ctx.state });
  },
});

interface ParentState {
  readonly kid: number;
  readonly seen: readonly number[];
  readonly outcomes: readonly Outcome[];
}

type ParentAction =
  | { readonly kind: "parent.inline"; readonly n: number }
  | { readonly kind: "parent.queued"; readonly n: number }
  | { readonly kind: "parent.saw"; readonly value: number };

const slot = child<ParentState>()("kid", kid);

const parent = component<ParentState>()({
  name: "parent",
  actions: message<ParentAction>("parent.action"),
  reduce(ctx, action) {
    switch (action.kind) {
      case "parent.inline": {
        const outcome = ctx.reduceChild(slot, { kind: "kid.bump", n: action.n });
        ctx.update((s) => ({ ...s, outcomes: [...s.outcomes, outcome] }));
        break;
      }
      case "parent.queued":
        ctx.toChild(slot, { kind: "kid.bump", n: action.n });
        break;
      case "parent.saw":
        ctx.update((s) => ({ ...s, seen: [...s.seen, action.value] }));
        break;
    }
  },
  register(r) {
    r.child(slot, {
      lens: field("kid"),
      onOutput: (output, port) => port.emitAction({ kind: "parent.saw", value: output.value }),
    });
  },
});

test("inline and queued child calls", () => {
  const log = new TraceLog();
  const { store, root } = storeOf({ kid: 0, seen: [], outcomes: [] }, parent, [log]);
  store.dispatchOrThrow(root, { kind: "parent.inline", n: 2 });
  store.dispatchOrThrow(root, { kind: "parent.inline", n: 0 });
  store.dispatchOrThrow(root, { kind: "parent.queued", n: 3 });
  const s = store.state;
  assert.equal(s.kid, 5);
  assert.deepEqual(s.seen, [2, 5]);
  assert.deepEqual(s.outcomes, ["reduced", "refused"]);
  assert.deepEqual(
    log.entries.map((e) => `${e.id} ${e.path} ${e.kind} <${e.causal} d${e.depth}`),
    [
      "1 / parent.inline <1 d1",
      "2 / parent.saw <1 d2",
      "3 / parent.inline <3 d1",
      "4 / parent.queued <4 d1",
      "5 /kid kid.bump <4 d2",
      "6 / parent.saw <5 d3",
    ],
  );
  assert.equal(log.inline.length, 1, "one inline call told");
  assert.equal(log.refusals.length, 1, "one refusal");
});

function faultOf(
  reduce: (ctx: Ctx<number, undefined, CounterAction, never, never>) => void,
): string {
  const bad = component<number>()({ name: "bad", actions: counterActions, reduce });
  const { store, root } = storeOf(0, bad);
  const r = store.dispatchTo(root, { kind: "counter.add", n: 1 });
  assert.ok(!r.ok && r.error.kind === "faulted", "the Store faults");
  return r.error.message;
}

test("State after emitting faults", () => {
  assert.equal(
    faultOf((ctx) => {
      ctx.emitAction({ kind: "counter.reset" });
      ctx.set(1);
    }),
    "causet: set after the reducer started emitting",
  );
  assert.equal(
    faultOf((ctx) => {
      ctx.emitAction({ kind: "counter.reset" });
      ctx.newRequest();
    }),
    "causet: newRequest after the reducer started emitting",
  );
});

test("a context used after its reducer returned faults", () => {
  let kept: Ctx<number, undefined, CounterAction, never, never> | undefined;
  const keeper = component<number>()({
    name: "keeper",
    actions: counterActions,
    reduce(ctx, action) {
      if (action.kind === "counter.add") kept = ctx;
      else kept?.emitAction({ kind: "counter.add", n: 1 });
    },
  });
  const { store, root } = storeOf(0, keeper);
  store.dispatchOrThrow(root, { kind: "counter.add", n: 1 });
  assert.throws(() => kept?.state, /state after the reducer returned/);
  assert.deepEqual(store.dispatchTo(root, { kind: "counter.reset" }), {
    ok: false,
    error: { kind: "faulted", message: "causet: emitAction after the reducer returned" },
  });
});

test("a reducer that returns a promise faults", () => {
  const eager = component<number>()({
    name: "eager",
    actions: counterActions,
    // An asynchronous reducer is a bug, not a reducer that waits.
    reduce: (async (ctx: Ctx<number, undefined, CounterAction, never, never>) => {
      ctx.set(1);
    }) as unknown as (ctx: Ctx<number, undefined, CounterAction, never, never>) => void,
  });
  const { store, root } = storeOf(0, eager);
  const r = store.dispatchTo(root, { kind: "counter.add", n: 1 });
  assert.ok(!r.ok && r.error.kind === "faulted");
  assert.match(r.error.message, /returned a promise/);
  // What it changed before its first await stays: a fault rolls nothing back.
  assert.equal(store.state, 1);
});

// State set before a throw is kept, in a reducer and in an inline child: it
// reaches the Store as the reducer returns or throws, and a child's reaches
// its parent's as the child does, caught or not.
type RaiserAction =
  | { readonly kind: "raiser.set_then_raise" }
  | { readonly kind: "raiser.child_raises"; readonly caught: boolean };

interface RaiserState {
  readonly own: number;
  readonly child: number;
}

const breakingKid = component<number>()({
  name: "breaking_kid",
  actions: kidActions,
  reduce(ctx, action) {
    ctx.set(action.n);
    throw new Error("the kid broke");
  },
});

const breakingSlot = child<RaiserState>()("kid", breakingKid);

const raiser = component<RaiserState>()({
  name: "raiser",
  actions: message<RaiserAction>("raiser.action"),
  reduce(ctx, action) {
    if (action.kind === "raiser.set_then_raise") {
      ctx.update((s) => ({ ...s, own: 7 }));
      throw new Error("the parent broke");
    }
    ctx.update((s) => ({ ...s, own: 1 }));
    if (action.caught) {
      try {
        ctx.reduceChild(breakingSlot, { kind: "kid.bump", n: 9 });
      } catch {
        // Caught: the reducer carries on.
      }
      ctx.update((s) => ({ ...s, own: s.own + 1 }));
    } else {
      ctx.reduceChild(breakingSlot, { kind: "kid.bump", n: 9 });
    }
  },
  register(r) {
    r.child(breakingSlot, { lens: field("child") });
  },
});

test("State set before a raise is kept", () => {
  const run = (action: RaiserAction): [boolean, number, number] => {
    const { store, root } = storeOf({ own: 0, child: 0 }, raiser);
    const r = store.dispatchTo(root, action);
    return [!r.ok, store.state.own, store.state.child];
  };
  assert.deepEqual(run({ kind: "raiser.set_then_raise" }), [true, 7, 0], "the reducer raises");
  assert.deepEqual(run({ kind: "raiser.child_raises", caught: false }), [true, 1, 9], "uncaught");
  assert.deepEqual(run({ kind: "raiser.child_raises", caught: true }), [false, 2, 9], "caught");
});

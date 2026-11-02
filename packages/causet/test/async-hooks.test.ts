// Every hook runs to completion before the Store goes on. The type of a
// `void` hook (an Event adapter, an Output lowerer, an observer) accepts an
// async function, so a hook that returns a promise is refused as it
// returns: the Store faults, naming the hook. So does every admission check
// that returns one (a root guard, a slot guard, a component's own
// `isEnabled`), which would otherwise pass for a yes, on the queued path and
// inline. The promise's rejection, when it comes, belongs to that fault: it
// is never an unhandled rejection, which would end the process.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  type Component,
  child,
  component,
  field,
  Harness,
  ManualClock,
  message,
  Registry,
  rootPath,
  Store,
} from "../src/index.ts";
import type { Observer } from "../src/observers/index.ts";
import {
  type AppServices,
  type AppState,
  app,
  appServices,
  emptyApp,
  midLeaf,
} from "./support/guarded.ts";

type Tick = { readonly kind: "clock.tick" };
const ticks = message<Tick>("clock.tick");

type CountAction = { readonly kind: "count.add"; readonly n: number };
const countActions = message<CountAction>("count.action");

function storeOf<S, A, E, O>(state: S, comp: Component<S, undefined, A, E, O>) {
  const registry = new Registry<S, undefined>();
  registry.root(comp);
  const proto = registry.freezeOrThrow();
  const { sink, inbox } = eventBus(proto, { workerCapacity: 16, session: 1 });
  const store = Store.createOrThrow(proto, {
    state,
    services: undefined,
    inbox,
    clock: new ManualClock(1_000),
  });
  return { store, sink, root: proto.resolveOrThrow(rootPath(comp)) };
}

// The unhandled rejections while `f` runs and its promises settle.
async function unhandledAfter(f: () => void): Promise<unknown[]> {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    f();
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", listener);
  }
  return seen;
}

function assertFaulted(result: unknown, hook: string): void {
  const r = result as { ok: boolean; error?: { kind: string; message: string } };
  assert.equal(r.ok, false);
  assert.equal(r.error?.kind, "faulted");
  assert.match(r.error?.message ?? "", new RegExp(`${hook} returned a promise`));
}

test("an async Event adapter faults the Store, and its late Action is no unhandled rejection", async () => {
  const counter = component<number>()({
    name: "counter",
    actions: countActions,
    reduce(ctx, action) {
      ctx.update((n) => n + action.n);
    },
    register(r) {
      // Its Action comes after the adapter returned, through a port that is
      // no longer live: that throw rejects the promise.
      r.event(ticks, async (_, port) => {
        await null;
        port.emitAction({ kind: "count.add", n: 1 });
      });
    },
  });
  const { store, sink, root } = storeOf(0, counter);
  assert.ok(sink.trySendTo(root, ticks, { kind: "clock.tick" }).ok);
  const unhandled = await unhandledAfter(() => {
    assertFaulted(store.drainEvents(16), "an Event adapter");
  });
  assert.deepEqual(unhandled, []);
  assert.equal(store.state, 0);
});

test("an async Output lowerer faults the Store", async () => {
  type KidOutput = { readonly kind: "kid.done" };
  const kid = component<number>()({
    name: "kid",
    actions: countActions,
    outputs: message<KidOutput>("kid.output"),
    reduce(ctx, action) {
      ctx.update((n) => n + action.n);
      ctx.emitOutput({ kind: "kid.done" });
    },
  });
  interface Parent {
    readonly kid: number;
    readonly done: number;
  }
  type ParentAction = { readonly kind: "parent.bump" } | { readonly kind: "parent.done" };
  const slot = child<Parent>()("kid", kid);
  const parent = component<Parent>()({
    name: "parent",
    actions: message<ParentAction>("parent.action"),
    reduce(ctx, action) {
      if (action.kind === "parent.bump") ctx.reduceChild(slot, { kind: "count.add", n: 1 });
      else ctx.update((s) => ({ ...s, done: s.done + 1 }));
    },
    register(r) {
      r.child(slot, {
        lens: field("kid"),
        onOutput: async (_, port) => {
          await null;
          port.emitAction({ kind: "parent.done" });
        },
      });
    },
  });
  const { store, root } = storeOf({ kid: 0, done: 0 }, parent);
  const unhandled = await unhandledAfter(() => {
    assertFaulted(store.dispatchTo(root, { kind: "parent.bump" }), "an Output lowerer");
  });
  assert.deepEqual(unhandled, []);
  assert.equal(store.state.done, 0);
});

test("an async reducer that throws faults the Store, with no unhandled rejection", async () => {
  const thrower = component<number>()({
    name: "thrower",
    actions: countActions,
    reduce: (async () => {
      throw new Error("after all");
    }) as unknown as () => void,
  });
  const { store, root } = storeOf(0, thrower);
  const unhandled = await unhandledAfter(() => {
    assertFaulted(store.dispatchTo(root, { kind: "count.add", n: 1 }), "a reducer");
  });
  assert.deepEqual(unhandled, []);
});

test("an async observer faults the Store; an async fault callback's rejection is dropped", async () => {
  const counter = component<number>()({
    name: "counter",
    actions: countActions,
    reduce(ctx, action) {
      ctx.update((n) => n + action.n);
    },
  });
  const { store, root } = storeOf(0, counter);
  const late: Observer = {
    actionStart: async () => {
      await null;
      throw new Error("too late to tell");
    },
  };
  const faultSeen: Observer = {
    fault: async () => {
      throw new Error("a fault callback's own failure");
    },
  };
  store.addObserver(late);
  store.addObserver(faultSeen);
  const unhandled = await unhandledAfter(() => {
    assertFaulted(store.dispatchTo(root, { kind: "count.add", n: 1 }), "an observer");
  });
  assert.deepEqual(unhandled, []);
});

test("an async root guard faults the Store, rather than pass for a yes", async () => {
  const registry = new Registry<AppState, AppServices>();
  registry.root(app);
  // Its promise is truthy, and it rejects later.
  const guard = async (): Promise<boolean> => {
    await null;
    throw new Error("too late to refuse");
  };
  registry.admit(midLeaf(), guard as unknown as () => boolean);
  const proto = registry.freezeOrThrow();
  const { inbox } = eventBus(proto, { workerCapacity: 16 });
  const store = Store.createOrThrow(proto, {
    state: { ...emptyApp, limit: 1_000 },
    services: appServices,
    inbox,
    clock: new ManualClock(1_000),
  });
  const leaf = proto.resolveOrThrow(midLeaf());
  const unhandled = await unhandledAfter(() => {
    assertFaulted(store.dispatchTo(leaf, { kind: "leaf.add", n: 1 }), "a root guard");
  });
  assert.deepEqual(unhandled, []);
  assert.equal(store.state.mid.leaf?.total, 0);
});

test("an async slot guard or enabling check faults the Store, queued and inline", async () => {
  // Its promise is truthy, and it rejects later.
  const late = (async (): Promise<boolean> => {
    await null;
    throw new Error("too late to refuse");
  }) as unknown as () => boolean;
  const add = (ctx: { update(f: (n: number) => number): void }, action: CountAction) =>
    ctx.update((n) => n + action.n);
  const kid = component<number>()({ name: "kid", actions: countActions, reduce: add });
  const checkedKid = component<number>()({
    name: "checked-kid",
    actions: countActions,
    isEnabled: late,
    reduce: add,
  });
  interface Parent {
    readonly guarded: number;
    readonly checked: number;
  }
  const guarded = child<Parent>()("guarded", kid);
  const checked = child<Parent>()("checked", checkedKid);
  type ParentAction = {
    readonly kind: "parent.call" | "parent.queue";
    readonly slot: "guarded" | "checked";
  };
  const one: CountAction = { kind: "count.add", n: 1 };
  const parent = component<Parent>()({
    name: "parent",
    actions: message<ParentAction>("parent.action"),
    reduce(ctx, action) {
      if (action.kind === "parent.call") {
        if (action.slot === "guarded") ctx.reduceChild(guarded, one);
        else ctx.reduceChild(checked, one);
      } else if (action.slot === "guarded") ctx.toChild(guarded, one);
      else ctx.toChild(checked, one);
    },
    register(r) {
      r.child(guarded, { lens: field("guarded"), guard: late });
      r.child(checked, { lens: field("checked") });
    },
  });
  const hooks = [
    ["guarded", "a slot guard"],
    ["checked", "an enabling check"],
  ] as const;
  for (const kind of ["parent.queue", "parent.call"] as const) {
    for (const [slot, hook] of hooks) {
      const { store, root } = storeOf({ guarded: 0, checked: 0 }, parent);
      const unhandled = await unhandledAfter(() => {
        assertFaulted(store.dispatchTo(root, { kind, slot }), hook);
      });
      assert.deepEqual(unhandled, [], `${kind} to ${slot}`);
      assert.deepEqual(store.state, { guarded: 0, checked: 0 });
    }
  }
  // The component's own check under a Harness too.
  const unhandled = await unhandledAfter(() => {
    assert.throws(() => new Harness().isEnabled(checkedKid, 0, one), {
      message: /an enabling check returned a promise/,
    });
  });
  assert.deepEqual(unhandled, []);
});

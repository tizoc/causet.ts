// Port of the Rust tests/composite.rs (and the OCaml port's).
//
// A leaf with no Effects, a composite holding it, and a root mounting the
// composite twice: `/primary` and `/secondary`, each with its own `leaf`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  type Child,
  child,
  component,
  field,
  message,
  type Outcome,
  type Port,
  type Protocol,
  Registry,
  type RequestId,
  rootPath,
  Store,
} from "../src/index.ts";
import { TraceLog } from "../src/observers/index.ts";

// Leaf: no Effects, reports one Output.
interface LeafState {
  readonly value: number;
  readonly requests: readonly RequestId[];
}

type LeafAction =
  | { readonly kind: "leaf.bump"; readonly n: number }
  | { readonly kind: "leaf.request" }
  | { readonly kind: "leaf.panic" };

type LeafOutput = { readonly kind: "leaf.bumped"; readonly value: number };

const leaf = component<LeafState>()({
  name: "leaf",
  actions: message<LeafAction>("leaf.action"),
  outputs: message<LeafOutput>("leaf.output"),
  reduce(ctx, action) {
    switch (action.kind) {
      case "leaf.bump":
        ctx.update((s) => ({ ...s, value: s.value + action.n }));
        ctx.emitOutput({ kind: "leaf.bumped", value: ctx.state.value });
        break;
      case "leaf.request": {
        const request = ctx.newRequest();
        ctx.update((s) => ({ ...s, requests: [...s.requests, request] }));
        break;
      }
      case "leaf.panic":
        throw new Error("leaf panicked");
    }
  },
});

const emptyLeaf: LeafState = { value: 0, requests: [] };

// Composite: holds a Leaf, calls it inline or queued, lowers its Outputs.
interface CompositeState {
  readonly leaf: LeafState;
  readonly requests: readonly RequestId[];
  readonly afterChild: boolean;
  readonly seen: readonly number[];
}

type CompositeAction =
  | { readonly kind: "composite.work" }
  | { readonly kind: "composite.bump_inline"; readonly n: number }
  | { readonly kind: "composite.bump_queued"; readonly n: number }
  | { readonly kind: "composite.leaf_bumped"; readonly value: number }
  | { readonly kind: "composite.panic_in_child" }
  | { readonly kind: "composite.use_ghost" };

type CompositeOutput = { readonly kind: "composite.reported"; readonly value: number };

const compositeActions = message<CompositeAction>("composite.action");
const compositeOutputs = message<CompositeOutput>("composite.output");

const leafSlot = child<CompositeState>()("leaf", leaf);
// Never bound.
const ghostSlot = child<CompositeState>()("ghost", leaf);

const composite = component<CompositeState>()({
  name: "composite",
  actions: compositeActions,
  outputs: compositeOutputs,
  reduce(ctx, action) {
    switch (action.kind) {
      case "composite.work": {
        const first = ctx.newRequest();
        ctx.update((s) => ({ ...s, requests: [...s.requests, first] }));
        ctx.reduceChild(leafSlot, { kind: "leaf.request" });
        const last = ctx.newRequest();
        ctx.update((s) => ({ ...s, requests: [...s.requests, last] }));
        break;
      }
      case "composite.bump_inline":
        ctx.reduceChild(leafSlot, { kind: "leaf.bump", n: action.n });
        ctx.update((s) => ({ ...s, afterChild: true }));
        break;
      case "composite.bump_queued":
        ctx.toChild(leafSlot, { kind: "leaf.bump", n: action.n });
        break;
      case "composite.leaf_bumped":
        ctx.update((s) => ({ ...s, seen: [...s.seen, action.value] }));
        ctx.emitOutput({ kind: "composite.reported", value: action.value });
        break;
      case "composite.panic_in_child":
        ctx.reduceChild(leafSlot, { kind: "leaf.panic" });
        ctx.update((s) => ({ ...s, afterChild: true }));
        break;
      case "composite.use_ghost":
        ctx.reduceChild(ghostSlot, { kind: "leaf.bump", n: 1 });
        break;
    }
  },
  register(r) {
    r.child(leafSlot, {
      lens: field("leaf"),
      onOutput: (output, port) =>
        port.emitAction({ kind: "composite.leaf_bumped", value: output.value }),
    });
  },
});

const emptyComposite: CompositeState = {
  leaf: emptyLeaf,
  requests: [],
  afterChild: false,
  seen: [],
};

// App: the root, mounting Composite twice.
interface AppState {
  readonly primary: CompositeState;
  readonly secondary: CompositeState;
  readonly secondaryOpen: boolean;
  readonly reports: ReadonlyArray<readonly [string, number]>;
  readonly inlineOutcomes: readonly Outcome[];
}

type AppAction =
  | { readonly kind: "app.reported"; readonly slot: string; readonly value: number }
  | { readonly kind: "app.open_secondary" }
  | { readonly kind: "app.work_secondary_inline" }
  | { readonly kind: "app.work_secondary_queued" };

const appActions = message<AppAction>("app.action");

const primarySlot = child<AppState>()("primary", composite);
const secondarySlot = child<AppState>()("secondary", composite);

// One lowerer for both mounts: the slot says which one reported.
function lowerComposite(
  output: CompositeOutput,
  port: Port<AppAction, AppState>,
  slot: Child<AppState, typeof composite>,
): void {
  port.emitAction({ kind: "app.reported", slot: slot.name, value: output.value });
}

const app = component<AppState>()({
  name: "app",
  actions: appActions,
  reduce(ctx, action) {
    switch (action.kind) {
      case "app.reported":
        ctx.update((s) => ({
          ...s,
          reports: [...s.reports, [action.slot, action.value] as const],
        }));
        break;
      case "app.open_secondary":
        ctx.update((s) => ({ ...s, secondaryOpen: true }));
        break;
      case "app.work_secondary_inline": {
        const outcome = ctx.reduceChild(secondarySlot, { kind: "composite.work" });
        ctx.update((s) => ({ ...s, inlineOutcomes: [...s.inlineOutcomes, outcome] }));
        break;
      }
      case "app.work_secondary_queued":
        ctx.toChild(secondarySlot, { kind: "composite.work" });
        break;
    }
  },
  register(r) {
    r.child(primarySlot, { lens: field("primary"), onOutput: lowerComposite });
    r.child(secondarySlot, {
      lens: field("secondary"),
      guard: (app) => app.secondaryOpen,
      onOutput: lowerComposite,
    });
  },
});

const emptyApp: AppState = {
  primary: emptyComposite,
  secondary: emptyComposite,
  secondaryOpen: false,
  reports: [],
  inlineOutcomes: [],
};

function protocol(): Protocol<AppState, undefined> {
  const registry = new Registry<AppState, undefined>();
  registry.root(app);
  return registry.freezeOrThrow();
}

function store(p: Protocol<AppState, undefined>): { s: Store<AppState, undefined>; log: TraceLog } {
  const { inbox } = eventBus(p, { workerCapacity: 16 });
  const s = Store.createOrThrow(p, { state: emptyApp, services: undefined, inbox });
  const log = new TraceLog();
  s.addObserver(log);
  return { s, log };
}

const root = rootPath(app);
const primaryPath = root.child(primarySlot);
const secondaryPath = root.child(secondarySlot);
const kinds = (log: TraceLog): string[] => log.entries.map((e) => e.kind);
const executed = { ok: true, outcome: "executed" } as const;

test("composite mounted twice gets distinct paths and ids", () => {
  const p = protocol();
  const primaryLeaf = p.resolveOrThrow(primaryPath.child(leafSlot));
  const secondaryLeaf = p.resolveOrThrow(secondaryPath.child(leafSlot));
  assert.equal(p.pathOf(primaryLeaf), "/primary/leaf");
  assert.equal(p.pathOf(secondaryLeaf), "/secondary/leaf");
  assert.notEqual(p.instanceOf(primaryLeaf), p.instanceOf(secondaryLeaf));
  // xxh3-64, seed 0, of the path: a fixed value that recordings depend on.
  assert.equal(p.instanceOf(primaryLeaf), 0xdb38_8269_9235_059dn);
});

test("leaf without effects reports through both lowerers", () => {
  const p = protocol();
  const { s, log } = store(p);
  const leafMount = p.resolveOrThrow(primaryPath.child(leafSlot));
  const compositeMount = p.resolveOrThrow(primaryPath);
  assert.deepEqual(s.dispatchTo(leafMount, { kind: "leaf.bump", n: 3 }), executed);
  const st = s.state;
  assert.equal(st.primary.leaf.value, 3);
  assert.equal(st.secondary.leaf.value, 0);
  assert.deepEqual(st.primary.seen, [3]);
  assert.deepEqual(st.reports, [["primary", 3]]);
  const entries = log.entries;
  assert.deepEqual(
    entries.map((e) => `${e.path} ${e.kind}`),
    ["/primary/leaf leaf.bump", "/primary composite.leaf_bumped", "/ app.reported"],
  );
  // The lowered Action keeps the leaf as provenance, with the Output's
  // emission ordinal and its own lowering ordinal.
  const lowered = entries[1]?.origin;
  assert.ok(lowered);
  assert.equal(lowered.causal, entries[0]?.id);
  assert.equal(lowered.component, p.instanceOf(leafMount));
  assert.deepEqual([lowered.emissionOrdinal, lowered.loweringOrdinal], [0, 0]);
  assert.equal(entries[2]?.origin?.component, p.instanceOf(compositeMount));
});

test("parent and inline child share one request counter", () => {
  const p = protocol();
  const { s, log } = store(p);
  const primary = p.resolveOrThrow(primaryPath);
  assert.deepEqual(s.dispatchTo(primary, { kind: "composite.work" }), executed);
  const parent = s.state.primary.requests;
  const kid = s.state.primary.leaf.requests;
  assert.equal(parent.length, 2);
  assert.equal(kid.length, 1);
  // One execution: the parent's first request, the child's, the parent's last.
  const execution = parent[0]?.execution;
  assert.ok([...parent, ...kid].every((r) => r.execution === execution && r.session === s.session));
  assert.deepEqual([parent[0]?.index, kid[0]?.index, parent[1]?.index], [0, 1, 2]);
  // The inline call added no execution of its own.
  assert.equal(log.entries.length, 1);
});

test("inline and queued calls differ in executions", () => {
  const p = protocol();
  const { s, log } = store(p);
  const primary = p.resolveOrThrow(primaryPath);
  assert.deepEqual(s.dispatchTo(primary, { kind: "composite.bump_inline", n: 2 }), executed);
  assert.deepEqual(kinds(log), ["composite.bump_inline", "composite.leaf_bumped", "app.reported"]);
  assert.ok(s.state.primary.afterChild);
  assert.deepEqual(s.dispatchTo(primary, { kind: "composite.bump_queued", n: 5 }), executed);
  assert.deepEqual(kinds(log).slice(3), [
    "composite.bump_queued",
    "leaf.bump",
    "composite.leaf_bumped",
    "app.reported",
  ]);
  assert.equal(s.state.primary.leaf.value, 7);
});

test("one lowerer serves both mounts", () => {
  const p = protocol();
  const { s } = store(p);
  const appMount = p.resolveOrThrow(root);
  const primary = p.resolveOrThrow(primaryPath);
  const secondary = p.resolveOrThrow(secondaryPath);
  assert.deepEqual(s.dispatchTo(appMount, { kind: "app.open_secondary" }), executed);
  assert.deepEqual(s.dispatchTo(primary, { kind: "composite.bump_inline", n: 1 }), executed);
  assert.deepEqual(s.dispatchTo(secondary, { kind: "composite.bump_inline", n: 4 }), executed);
  assert.deepEqual(s.state.reports, [
    ["primary", 1],
    ["secondary", 4],
  ]);
  assert.deepEqual([s.state.primary.leaf.value, s.state.secondary.leaf.value], [1, 4]);
});

test("parent guard refuses every route", () => {
  const p = protocol();
  const { s, log } = store(p);
  const appMount = p.resolveOrThrow(root);
  const secondary = p.resolveOrThrow(secondaryPath);
  // External dispatch.
  assert.deepEqual(s.dispatchTo(secondary, { kind: "composite.work" }), {
    ok: true,
    outcome: "disabled",
  });
  // Inline call from the parent.
  assert.deepEqual(s.dispatchTo(appMount, { kind: "app.work_secondary_inline" }), executed);
  assert.deepEqual(s.state.inlineOutcomes, ["refused"]);
  // Queued send from the parent: refused at dequeue, so no execution.
  assert.deepEqual(s.dispatchTo(appMount, { kind: "app.work_secondary_queued" }), executed);
  assert.ok(log.entries.every((e) => e.path !== "/secondary"));
  assert.equal(s.state.secondary.requests.length, 0);

  assert.deepEqual(s.dispatchTo(appMount, { kind: "app.open_secondary" }), executed);
  assert.deepEqual(s.dispatchTo(appMount, { kind: "app.work_secondary_inline" }), executed);
  assert.deepEqual(s.state.inlineOutcomes, ["refused", "reduced"]);
  assert.equal(s.state.secondary.requests.length, 2);
});

test("an inline call makes no execution of its own", () => {
  const p = protocol();
  const { s, log } = store(p);
  const primary = p.resolveOrThrow(primaryPath);
  assert.deepEqual(s.dispatchTo(primary, { kind: "composite.bump_inline", n: 1 }), executed);
  assert.deepEqual(
    log.entries.map((e) => `${e.path} ${e.kind}`),
    ["/primary composite.bump_inline", "/primary composite.leaf_bumped", "/ app.reported"],
  );
  // The leaf's Action ran inside the composite's execution.
  assert.deepEqual(
    log.inline.map((i) => `${i.path} ${i.kind} within ${i.within}`),
    [`/primary/leaf leaf.bump within ${log.entries[0]?.id}`],
  );
});

test("panic in inline child faults and parent never resumes", () => {
  const p = protocol();
  const { s } = store(p);
  const primary = p.resolveOrThrow(primaryPath);
  const faulted = { ok: false, error: { kind: "faulted", message: "leaf panicked" } };
  assert.deepEqual(s.dispatchTo(primary, { kind: "composite.panic_in_child" }), faulted);
  assert.equal(s.state.primary.afterChild, false, "the parent never resumed");
  assert.deepEqual(s.dispatchTo(primary, { kind: "composite.work" }), faulted);
});

test("unbound slot faults at the call", () => {
  const p = protocol();
  const { s } = store(p);
  const r = s.dispatchTo(p.resolveOrThrow(primaryPath), { kind: "composite.use_ghost" });
  assert.ok(!r.ok && r.error.kind === "faulted");
  assert.match(r.error.message, /slot ghost is not bound under \/primary/);
});

test("mount from another protocol is rejected", () => {
  const first = protocol();
  const second = protocol();
  const { s } = store(second);
  const foreign = first.resolveOrThrow(primaryPath);
  assert.deepEqual(s.dispatchTo(foreign, { kind: "composite.work" }), {
    ok: false,
    error: { kind: "foreignMount" },
  });
  // The same Protocol serves several Stores.
  const other = store(first).s;
  assert.deepEqual(other.dispatchTo(foreign, { kind: "composite.work" }), executed);
});

test("freeze rejects an unlowered output and a reporting root", () => {
  const cSlot = child<AppState>()("c", composite);
  const bare = component<AppState>()({
    name: "bare",
    actions: appActions,
    reduce() {},
    register(r) {
      // Composite reports Outputs, but no lowerer is bound.
      r.child(cSlot, { lens: field("primary") });
    },
  });
  const registry = new Registry<AppState, undefined>();
  registry.root(bare);
  const frozen = registry.freeze();
  assert.ok(!frozen.ok);
  assert.deepEqual(
    frozen.problems.filter((p) => p.kind === "noLowerer"),
    [{ kind: "noLowerer", path: "/c" }],
  );

  const reporting = component<CompositeState>()({
    name: "reporting",
    actions: compositeActions,
    outputs: compositeOutputs,
    reduce() {},
  });
  const second = new Registry<CompositeState, undefined>();
  second.root(reporting);
  const r = second.freeze();
  assert.ok(!r.ok);
  assert.deepEqual(r.problems, [{ kind: "rootHasOutputs" }]);
});

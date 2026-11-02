// Observers by callback: each observer is called at the boundaries it has a
// callback for, read as it is added, and a boundary none of them listens to
// is skipped whole. Skipping changes nothing an observer can see: every
// phase places its own reports, so none waits at a boundary nobody hears.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  bugCondition,
  child,
  component,
  field,
  ManualClock,
  message,
  Registry,
  rootPath,
  Store,
} from "../src/index.ts";
import { phaseDebug } from "../src/observe.ts";
import { BugLog, type BugReport, type Observer, TraceLog } from "../src/observers/index.ts";

type KidAction = { readonly kind: "kid.guarded" } | { readonly kind: "kid.go" };
const kid = component<number>()({
  name: "kid",
  actions: message<KidAction>("kid.action"),
  reduce(ctx) {
    ctx.update((n) => n + 1);
  },
});

interface Parent {
  readonly kid: number;
}
type ParentAction = { readonly kind: "parent.both" };
const kidSlot = child<Parent>()("kid", kid);

// Queues an Action its guard refuses, with a report, then one it admits.
const parent = component<Parent>()({
  name: "parent",
  actions: message<ParentAction>("parent.action"),
  reduce(ctx) {
    ctx.toChild(kidSlot, { kind: "kid.guarded" });
    ctx.toChild(kidSlot, { kind: "kid.go" });
  },
  register(r) {
    r.child(kidSlot, {
      lens: field("kid"),
      guard(_, action) {
        if (action.kind !== "kid.guarded") return true;
        bugCondition("guard refuses");
        return false;
      },
    });
  },
});

function storeWith(...observers: Observer[]) {
  const registry = new Registry<Parent, undefined>();
  registry.root(parent);
  const proto = registry.freezeOrThrow();
  const { inbox } = eventBus(proto, { workerCapacity: 16, session: 1 });
  const store = Store.createOrThrow(proto, {
    state: { kid: 0 },
    services: undefined,
    inbox,
    clock: new ManualClock(1_000),
  });
  for (const o of observers) store.addObserver(o);
  return { store, root: proto.resolveOrThrow(rootPath(parent)) };
}

const placed = (r: BugReport): string =>
  `${r.message} | ${phaseDebug(r.place?.phase ?? { kind: "clock" })} | ${r.place?.at}`;

test("each observer is called at the boundaries it has callbacks for, in the order added", () => {
  const calls: string[] = [];
  const startAndSettled: Observer = {
    actionStart: (e) => calls.push(`a start ${e.kind}`),
    actionSettled: (e) => calls.push(`a settled ${e.kind}`),
  };
  const finishOnly: Observer = { actionFinish: (e) => calls.push(`b finish ${e.kind}`) };
  const refusals: Observer = { actionRefused: (r) => calls.push(`c refused ${r.kind}`) };
  const { store, root } = storeWith(startAndSettled, finishOnly, refusals);
  store.dispatchOrThrow(root, { kind: "parent.both" });
  assert.deepEqual(calls, [
    "a start parent.both",
    "b finish parent.both",
    "c refused kid.guarded",
    "a start kid.go",
    "b finish kid.go",
    "a settled kid.go",
    "a settled parent.both",
  ]);
});

test("callbacks are read as the observer is added", () => {
  const calls: string[] = [];
  const late: Observer = {};
  const { store, root } = storeWith(late);
  late.actionStart = (e) => calls.push(e.kind);
  store.dispatchOrThrow(root, { kind: "parent.both" });
  assert.deepEqual(calls, [], "added after the observer: not called");
  store.clearObservers();
  store.addObserver(late);
  store.dispatchOrThrow(root, { kind: "parent.both" });
  assert.deepEqual(calls, ["parent.both", "kid.go"]);
});

test("a report at a skipped boundary is placed as when every boundary is observed", () => {
  // The guard's report belongs to the execution that queued the refused
  // Action, even when the next queued Action runs before the root input ends.
  const alone = new BugLog();
  const a = storeWith(alone);
  a.store.dispatchOrThrow(a.root, { kind: "parent.both" });
  const watched = new BugLog();
  const b = storeWith(watched, new TraceLog());
  b.store.dispatchOrThrow(b.root, { kind: "parent.both" });
  assert.deepEqual(alone.reports.map(placed), ["guard refuses | Admission | 1"]);
  assert.deepEqual(alone.reports.map(placed), watched.reports.map(placed));
});

test("an observer of reports alone reads no execution's kind", () => {
  type Odd = { readonly kind: "odd.go" };
  const odd = component<number>()({
    name: "odd",
    actions: message<Odd>("odd.action", {
      kind: () => {
        throw new Error("no kind");
      },
    }),
    reduce(ctx) {
      ctx.update((n) => n + 1);
    },
  });
  const registry = new Registry<number, undefined>();
  registry.root(odd);
  const proto = registry.freezeOrThrow();
  const { inbox } = eventBus(proto, { workerCapacity: 16, session: 1 });
  const store = Store.createOrThrow(proto, { state: 0, services: undefined, inbox });
  store.addObserver(new BugLog());
  const root = proto.resolveOrThrow(rootPath(odd));
  assert.deepEqual(store.dispatchTo(root, { kind: "odd.go" }), { ok: true, outcome: "executed" });
  store.addObserver({ actionStart: () => {} });
  const r = store.dispatchTo(root, { kind: "odd.go" });
  assert.ok(!r.ok && r.error.kind === "faulted", "telling a start reads the kind");
});

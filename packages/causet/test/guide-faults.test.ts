// The two examples of the guide's scheduling page that the other ports
// test: "Faults" (a throw faults the Store, nothing is rolled back) and
// "Bug reports" (the fallback runs, the report is placed).

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import { bugCondition, component, message, Registry, rootPath, Store } from "../src/index.ts";
import { phaseDebug } from "../src/observe.ts";
import { BugLog } from "../src/observers/index.ts";

type Fragile = { readonly kind: "fragile.fine" } | { readonly kind: "fragile.break" };

const glass = component<number>()({
  name: "glass",
  actions: message<Fragile>("fragile.action"),
  reduce(ctx, action) {
    ctx.update((n) => n + 1);
    if (action.kind === "fragile.break") throw new Error("broke");
  },
});

test("faults keep what the reducer changed", () => {
  const registry = new Registry<number, undefined>();
  registry.root(glass);
  const p = registry.freezeOrThrow();
  const { inbox } = eventBus(p, { workerCapacity: 16 });
  const store = Store.createOrThrow(p, { state: 0, services: undefined, inbox });
  const m = p.resolveOrThrow(rootPath(glass));
  const faulted = { ok: false, error: { kind: "faulted", message: "broke" } };
  assert.deepEqual(store.dispatchTo(m, { kind: "fragile.break" }), faulted);
  assert.deepEqual(store.dispatchTo(m, { kind: "fragile.fine" }), faulted, "and every later call");
  assert.equal(store.state, 1, "the reducer's change before the throw stays");
  assert.equal(store.fault, "broke");
  assert.match(store.faultLocation ?? "", /guide-faults\.test\.ts:\d+$/);
});

interface Shelf {
  readonly titles: readonly string[];
  readonly index: ReadonlyMap<string, number>;
}

type Take = { readonly kind: "shelf.take"; readonly title: string };

// A helper with no context: the report finds its Store by itself.
function takeTitle(shelf: Shelf, title: string): [Shelf, string | undefined] {
  const at = shelf.index.get(title);
  if (at === undefined) return [shelf, undefined];
  const index = new Map(shelf.index);
  index.delete(title);
  const next = { ...shelf, index };
  const found = shelf.titles[at];
  if (found === undefined) {
    bugCondition("the index names a title the shelf does not have", { title, at });
    return [next, undefined]; // the fallback: as if it were not there
  }
  return [next, found];
}

const shelves = component<Shelf>()({
  name: "shelves",
  actions: message<Take>("shelf.action"),
  reduce: (ctx, action) => ctx.update((s) => takeTitle(s, action.title)[0]),
});

test("a bug report lets the store run on", () => {
  const registry = new Registry<Shelf, undefined>();
  registry.root(shelves);
  const p = registry.freezeOrThrow();
  const { inbox } = eventBus(p, { workerCapacity: 16 });
  const broken: Shelf = { titles: [], index: new Map([["Dune", 3]]) };
  const store = Store.createOrThrow(p, { state: broken, services: undefined, inbox });
  const log = new BugLog();
  store.addObserver(log);
  const m = p.resolveOrThrow(rootPath(shelves));
  assert.deepEqual(store.dispatchTo(m, { kind: "shelf.take", title: "Dune" }), {
    ok: true,
    outcome: "executed",
  });
  assert.equal(log.reports.length, 1);
  const report = log.reports[0];
  assert.ok(report?.place);
  assert.deepEqual([phaseDebug(report.place.phase), report.place.path], ["Reducer", "/"]);
  // Fields are kept by their Debug form, as the Rust port keeps them.
  assert.deepEqual(report.fields, [
    ["title", '"Dune"'],
    ["at", "3"],
  ]);
});

// Invariant edges (the Rust port's causet-test tests/invariant_edges.rs, as
// the OCaml port has it): an Action's kind is read inside the Store's fault
// boundary, and only once it is admitted or to tell an observer of its
// refusal; a checker's own bug reports reach observers; a refused Action
// settles no group; and a failed publication leaves no member behind.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus } from "../../src/hosting/index.ts";
import {
  bugCondition,
  component,
  ManualClock,
  message,
  Registry,
  rootPath,
  Store,
} from "../../src/index.ts";
import { BugLog, type Phase } from "../../src/observers/index.ts";
import { Group, Node } from "../../src/test/index.ts";

type Input =
  | { readonly kind: "review.inc" }
  | { readonly kind: "review.refused" }
  | { readonly kind: "review.panic_kind" }
  /** Refused, and its kind throws: a refused Action's kind is never read. */
  | { readonly kind: "review.refused_kind" };

const inputs = message<Input>("review.invariant.action", {
  kind: (input) => {
    if (input.kind === "review.panic_kind" || input.kind === "review.refused_kind") {
      throw new Error("the kind callback failed");
    }
    return input.kind;
  },
});

const counter = component<number>()({
  name: "counter",
  actions: inputs,
  isEnabled: (_, action) =>
    action.kind !== "review.refused" && action.kind !== "review.refused_kind",
  reduce(ctx) {
    ctx.update((n) => n + 1);
  },
});

function store() {
  const registry = new Registry<number, undefined>();
  registry.root(counter);
  const proto = registry.freezeOrThrow();
  const { inbox } = eventBus(proto, { workerCapacity: 8 });
  const s = Store.createOrThrow(proto, {
    state: 0,
    services: undefined,
    inbox,
    clock: new ManualClock(0),
  });
  return { store: s, mount: proto.resolveOrThrow(rootPath(counter)) };
}

const isFaulted = (r: ReturnType<Store<number, undefined>["dispatchTo"]>): boolean =>
  !r.ok && r.error.kind === "faulted";

// The Rust Store reads every Action's kind, so there the ordinary Store
// faults too; this one, like the OCaml one, reads it only for an invariant
// or an observer, and runs the Action.
test("adding an invariant does not let a kind's throw escape the Store", () => {
  const ordinary = store();
  assert.deepEqual(ordinary.store.dispatchTo(ordinary.mount, { kind: "review.panic_kind" }), {
    ok: true,
    outcome: "executed",
  });
  const checked = store();
  checked.store.addInvariant("always valid", () => undefined);
  const r = checked.store.dispatchTo(checked.mount, { kind: "review.panic_kind" });
  assert.ok(isFaulted(r), `the kind's throw escaped; Store fault: ${checked.store.fault}`);
});

test("invariants do not read the kind of a refused Action", () => {
  const ordinary = store();
  assert.deepEqual(ordinary.store.dispatchTo(ordinary.mount, { kind: "review.refused_kind" }), {
    ok: true,
    outcome: "disabled",
  });
  const checked = store();
  checked.store.addInvariant("always valid", () => undefined);
  assert.deepEqual(checked.store.dispatchTo(checked.mount, { kind: "review.refused_kind" }), {
    ok: true,
    outcome: "disabled",
  });
  assert.equal(checked.store.fault, undefined);
});

// A refused Action's kind is read only to tell an observer of refusals: one
// that observes faults alone reads none. Once an observer of refusals is
// installed, reading the kind is part of telling it, and a kind that throws
// faults the Store as that observer boundary's fault.
test("a refused Action's kind is read only to tell an observer of refusals", () => {
  const faults: Phase[] = [];
  const unconcerned = store();
  unconcerned.store.addObserver({ fault: (f) => faults.push(f.phase) });
  assert.deepEqual(
    unconcerned.store.dispatchTo(unconcerned.mount, { kind: "review.refused_kind" }),
    { ok: true, outcome: "disabled" },
  );
  assert.equal(faults.length, 0, "no fault: the kind was not read");
  const observed = store();
  observed.store.addObserver({ actionRefused: () => {}, fault: (f) => faults.push(f.phase) });
  assert.ok(!observed.store.dispatchTo(observed.mount, { kind: "review.refused_kind" }).ok);
  assert.deepEqual(faults, [{ kind: "observer", boundary: "refused" }]);
});

test("group checks do not run for a refused Action", () => {
  const group = new Group<number>("pair");
  const node = Node.create("counter", counter, {
    state: 0,
    services: undefined,
    session: 1,
    clock: new ManualClock(0),
  }).publish(group, (n) => n);
  let calls = 0;
  group.check("settled roots", (_, step) => {
    if (step.step === "settled") calls++;
    return undefined;
  });
  assert.equal(
    node.dispatch(node.mount(rootPath(counter)), { kind: "review.refused" }),
    "disabled",
  );
  assert.equal(calls, 0, "no root execution settled");
});

test("a bug report inside a checker reaches the Store's observers", () => {
  const { store: s, mount } = store();
  const log = new BugLog();
  s.addObserver(log);
  s.addInvariant("diagnostic", (state) => {
    if (state === 1) bugCondition("diagnostic from inside a checker");
    return undefined;
  });
  s.dispatchOrThrow(mount, { kind: "review.inc" });
  assert.equal(log.reports.length, 1, "the callback's report was silently discarded");
  const r = log.reports[0];
  // Made while the checker ran, so placed under its phase.
  assert.deepEqual(r?.place?.phase, { kind: "invariant", name: "diagnostic" });
  assert.equal(r?.message, "diagnostic from inside a checker");
});

test("a failed publication does not leave a ghost member", () => {
  const group = new Group<number>("pair");
  group.check("positive", (views) => (views.get("counter") === 0 ? "zero" : undefined));
  const make = (state: number, session: number) =>
    Node.create("counter", counter, {
      state,
      services: undefined,
      session,
      clock: new ManualClock(0),
    });
  assert.throws(() => make(0, 1).publish(group, (n) => n), "the first publication failed");
  assert.doesNotThrow(
    () => make(1, 2).publish(group, (n) => n),
    "a dropped failed publication still occupies the name",
  );
});

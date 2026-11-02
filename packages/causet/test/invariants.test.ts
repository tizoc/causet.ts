// Invariants on the Store: when a checker runs, what it is told, and how a
// violation and a checker's own throw are reported without stopping the
// Store; taken out with their memory and restored into the next Store.
// Ported from the Rust port's tests/invariants.rs, as the OCaml port has it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import { component, ManualClock, message, Registry, rootPath, Store } from "../src/index.ts";
import type { InvariantStep } from "../src/invariants/index.ts";
import { phaseDebug } from "../src/observe.ts";
import { BugLog } from "../src/observers/index.ts";

type TallyAction =
  /** Refused when 0. */
  { readonly kind: "tally.add"; readonly n: number } | { readonly kind: "tally.boom" };

type TallyPing = { readonly kind: "tally.ping"; readonly n: number };
const tallyPings = message<TallyPing>("tally.ping");

const tally = component<number>()({
  name: "tally",
  actions: message<TallyAction>("tally.action"),
  isEnabled: (_, action) => action.kind !== "tally.add" || action.n !== 0,
  reduce(ctx, action) {
    if (action.kind === "tally.add") {
      ctx.update((n) => n + action.n);
      return;
    }
    ctx.set(999); // half changed, then the fault
    throw new Error("boom");
  },
  register(r) {
    r.event(tallyPings, (ping, port) => port.emitAction({ kind: "tally.add", n: ping.n }));
  },
});

function fixture() {
  const registry = new Registry<number, undefined>();
  registry.root(tally);
  const p = registry.freezeOrThrow();
  const { sink, inbox } = eventBus(p, { workerCapacity: 16 });
  const store = Store.createOrThrow(p, {
    state: 0,
    services: undefined,
    inbox,
    clock: new ManualClock(1_000),
  });
  const log = new BugLog();
  store.addObserver(log);
  return { store, sink, tally: p.resolveOrThrow(rootPath(tally)), log };
}

type Fixture = ReturnType<typeof fixture>;

// Every step a checker saw, in words.
function recording(seen: string[]) {
  return (state: number, step: InvariantStep): undefined => {
    const what =
      step.step === "settled"
        ? `${step.category === "action" ? "Action" : "Event"} ${step.kind} at ${step.path}`
        : step.step;
    seen.push(`${what}: ${state}`);
    return undefined;
  };
}

const add = (f: Fixture, n: number) => f.store.dispatchTo(f.tally, { kind: "tally.add", n });

function send(f: Fixture, n: number): void {
  assert.ok(f.sink.trySendTo(f.tally, tallyPings, { kind: "tally.ping", n }).ok);
}

test("a checker runs when added and after each settled root input only", () => {
  const f = fixture();
  const seen: string[] = [];
  f.store.addInvariant("records", recording(seen));
  add(f, 2);
  assert.deepEqual(add(f, 0), { ok: true, outcome: "disabled" });
  assert.deepEqual(f.store.drainEvents(8), { ok: true, delivered: 0 }, "an empty drain");
  send(f, 3);
  send(f, 4);
  assert.deepEqual(f.store.drainEvents(8), { ok: true, delivered: 2 }, "one check per Event");
  assert.deepEqual(seen, [
    "added: 0",
    "Action tally.add at /: 2",
    "Event tally.ping at /: 5",
    "Event tally.ping at /: 9",
  ]);
});

test("a settled step names its root input", () => {
  const f = fixture();
  const steps: Array<[number, string, number]> = [];
  f.store.addInvariant("steps", (_, step) => {
    if (step.step === "settled") steps.push([step.execution, step.category, step.time]);
  });
  add(f, 1);
  assert.deepEqual(steps, [[1, "action", 1_000]]);
});

test("no checker runs after a fault", () => {
  const f = fixture();
  const seen: string[] = [];
  f.store.addInvariant("records", recording(seen));
  const r = f.store.dispatchTo(f.tally, { kind: "tally.boom" });
  assert.ok(!r.ok && r.error.kind === "faulted");
  assert.deepEqual(seen, ["added: 0"], "never on the half-changed State");
});

test("a violation is a bug report and the store goes on", () => {
  const f = fixture();
  const line = Number(new Error().stack?.split("\n")[1]?.match(/:(\d+):\d+\)?$/)?.[1]) + 1;
  f.store.addInvariant("below ten", (n) => (n < 10 ? undefined : `${n} is not below ten`));
  add(f, 12);
  add(f, 1);
  assert.equal(f.log.reports.length, 2, "one per root input after which it fails");
  const report = f.log.reports[0];
  assert.ok(report?.place);
  assert.equal(phaseDebug(report.place.phase), 'Invariant("below ten")');
  assert.equal(report.place.at, 1);
  assert.deepEqual([report.message, report.line], ["12 is not below ten", line]);
  assert.deepEqual(report.fields, [["invariant", "below ten"]]);
  assert.ok(report.file.endsWith("invariants.test.ts"), `file ${report.file}`);
  assert.equal(f.store.state, 13);
});

test("a checker that panics is reported apart and disabled", () => {
  const f = fixture();
  let calls = 0;
  f.store.addInvariant("fragile", (n) => {
    calls++;
    if (n > 3) throw new Error(`cannot read ${n}`);
  });
  add(f, 5);
  add(f, 1);
  assert.equal(f.log.reports.length, 1);
  const report = f.log.reports[0];
  assert.ok(report?.place);
  assert.equal(phaseDebug(report.place.phase), 'InvariantPanic("fragile")');
  assert.match(report.message, /cannot read 5/);
  assert.equal(calls, 2, "added, then the panic; disabled after it");
});

test("invariants move into the next store with their memory", () => {
  const f = fixture();
  const seen: string[] = [];
  f.store.addInvariant("records", recording(seen));
  let most = 0;
  f.store.addInvariant("never decreases", (n, step) => {
    if (step.step === "restored") most = 0; // this application restores from scratch
    const broken = n < most;
    most = Math.max(most, n);
    return broken ? `${n} after ${most}` : undefined;
  });
  add(f, 7);
  const invariants = f.store.takeInvariants();
  assert.equal(invariants.length, 2);
  f.store.close();
  const g = fixture();
  g.store.restoreInvariants(invariants);
  add(g, 1);
  assert.deepEqual(seen.slice(2), ["restored: 0", "Action tally.add at /: 1"]);
  assert.equal(g.log.reports.length, 0, "the restored State is told apart");
});

// Taking the invariants leaves the Store none to run; restored into the
// next Store, they run there, and one disabled by its own throw stays
// disabled.
test("taken invariants leave, and a disabled one stays disabled", () => {
  const f = fixture();
  let calls = 0;
  f.store.addInvariant("fragile", (n) => {
    calls++;
    if (n > 3) throw new Error("cannot read past 3");
  });
  const seen: string[] = [];
  f.store.addInvariant("records", recording(seen));
  add(f, 5);
  assert.equal(calls, 2, "added, then the panic");
  const invariants = f.store.takeInvariants();
  assert.equal(invariants.length, 2, "both taken");
  assert.ok(!invariants.isEmpty());
  assert.ok(f.store.takeInvariants().isEmpty(), "none left behind");
  add(f, 1);
  assert.deepEqual(
    seen,
    ["added: 0", "Action tally.add at /: 5"],
    "the first Store runs none after the take",
  );
  f.store.close();
  const g = fixture();
  g.store.restoreInvariants(invariants);
  add(g, 9);
  assert.deepEqual(seen, [
    "added: 0",
    "Action tally.add at /: 5",
    "restored: 0",
    "Action tally.add at /: 9",
  ]);
  assert.equal(calls, 2, "the disabled one stays disabled");
  assert.equal(g.log.reports.length, 0, "and reports nothing more");
});

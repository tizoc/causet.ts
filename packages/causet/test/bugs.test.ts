// Bug reports (`bugCondition`): the caller's fallback runs, the report
// names its place, and observers get it. Ported from the Rust port's
// tests/bugs.rs, as the OCaml port has it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  bugCondition,
  type Clock,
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
import { phaseDebug } from "../src/observe.ts";
import {
  BugLog,
  type BugReport,
  defaultBugHook,
  type Observer,
  setBugHook,
} from "../src/observers/index.ts";

// A parent and a child, with every place a report can come from.
interface KidState {
  readonly pings: number;
}

type KidAction =
  | { readonly kind: "kid.ping"; readonly report: boolean }
  /** Its enabling check reports and refuses it. */
  | { readonly kind: "kid.refuse" }
  /** The parent's guard reports and refuses it. */
  | { readonly kind: "kid.guarded" }
  /** Reported as an Output the parent's lowerer reports about. */
  | { readonly kind: "kid.shout" }
  | { readonly kind: "kid.crash_report" };

type KidOutput = { readonly kind: "kid.shouted" };

const kid = component<KidState>()({
  name: "kid",
  actions: message<KidAction>("kid.action"),
  outputs: message<KidOutput>("kid.output"),
  isEnabled(_, action) {
    if (action.kind !== "kid.refuse") return true;
    bugCondition("kid refuses");
    return false;
  },
  reduce(ctx, action) {
    switch (action.kind) {
      case "kid.ping":
        if (action.report) bugCondition("kid ping", { pings: ctx.state.pings });
        ctx.update((s) => ({ pings: s.pings + 1 }));
        break;
      case "kid.crash_report":
        bugCondition("kid before panic");
        throw new Error("kid panic");
      case "kid.shout":
        ctx.emitOutput({ kind: "kid.shouted" });
        break;
      default:
        throw new Error("unreachable: refused");
    }
  },
});

interface TreeState {
  readonly kid: KidState;
  readonly notes: number;
}

type TreeAction =
  | {
      readonly kind: "tree.inline";
      readonly before: boolean;
      readonly kid: boolean;
      readonly after: boolean;
    }
  | { readonly kind: "tree.queue"; readonly action: "kid.refuse" | "kid.guarded" | "kid.shout" }
  | { readonly kind: "tree.fx" }
  | { readonly kind: "tree.noted" }
  | { readonly kind: "tree.crash" }
  | { readonly kind: "tree.admission_bug"; readonly refuse: boolean }
  | { readonly kind: "tree.fx_admission"; readonly refuse: boolean }
  | { readonly kind: "tree.inline_crash" };

type Work = { readonly kind: "tree.work"; readonly mode: number };
type Poked = { readonly kind: "tree.poked" };
const pokes = message<Poked>("tree.poked");
const kidSlot = child<TreeState>()("kid", kid);

const tree = component<TreeState>()({
  name: "tree",
  actions: message<TreeAction>("tree.action"),
  effects: message<Work>("tree.effect"),
  isEnabled(_, action) {
    if (action.kind !== "tree.admission_bug") return true;
    bugCondition("sync admission");
    return !action.refuse;
  },
  reduce(ctx, action) {
    switch (action.kind) {
      case "tree.inline":
        if (action.before) bugCondition("parent before");
        ctx.reduceChild(kidSlot, { kind: "kid.ping", report: action.kid });
        if (action.after) bugCondition("parent after");
        break;
      case "tree.queue":
        ctx.toChild(kidSlot, { kind: action.action });
        break;
      case "tree.fx":
        ctx.emitEffect({ kind: "tree.work", mode: 0 });
        break;
      case "tree.fx_admission":
        ctx.emitEffect({ kind: "tree.work", mode: action.refuse ? 2 : 1 });
        break;
      case "tree.inline_crash":
        ctx.reduceChild(kidSlot, { kind: "kid.crash_report" });
        break;
      case "tree.admission_bug":
      case "tree.noted":
        ctx.update((s) => ({ ...s, notes: s.notes + 1 }));
        break;
      case "tree.crash":
        bugCondition("about to crash");
        throw new Error("crashed");
    }
  },
  handle(ctx, work) {
    if (work.mode === 1 || work.mode === 2) {
      ctx.dispatch({ kind: "tree.admission_bug", refuse: work.mode === 2 });
    } else {
      bugCondition("handler before");
      ctx.dispatch({ kind: "tree.noted" });
      bugCondition("handler after");
    }
  },
  register(r) {
    r.event(pokes, (_, port) => {
      bugCondition("adapter");
      port.emitAction({ kind: "tree.noted" });
    });
    r.child(kidSlot, {
      lens: field("kid"),
      guard(_, action) {
        if (action.kind !== "kid.guarded") return true;
        bugCondition("guard refuses");
        return false;
      },
      onOutput(_, port) {
        bugCondition("lowered");
        port.emitAction({ kind: "tree.noted" });
      },
    });
  },
});

function protocol() {
  const registry = new Registry<TreeState, undefined>();
  registry.root(tree);
  return registry.freezeOrThrow();
}

function fixture(clock: Clock = new ManualClock(1000)) {
  const p = protocol();
  const { sink, inbox } = eventBus(p, { workerCapacity: 16 });
  const store = Store.createOrThrow(p, {
    state: { kid: { pings: 0 }, notes: 0 },
    services: undefined,
    inbox,
    clock,
  });
  const log = new BugLog();
  store.addObserver(log);
  return {
    store,
    sink,
    log,
    tree: p.resolveOrThrow(rootPath(tree)),
    kid: p.resolveOrThrow(rootPath(tree).child(kidSlot)),
  };
}

// A report as the Rust tests' `summary`: message, phase, execution, path.
function summary(r: BugReport): string {
  assert.ok(r.place, `${r.message}: made outside a Store`);
  return `${r.message} | ${phaseDebug(r.place.phase)} | ${r.place.at ?? "None"} | ${r.place.path}`;
}

function one(reports: readonly BugReport[]): BugReport {
  assert.equal(reports.length, 1, "one report");
  return reports[0] as BugReport;
}

test("a report is placed and the fallback runs", () => {
  const f = fixture();
  f.store.dispatchOrThrow(f.tree, { kind: "tree.inline", before: false, kid: true, after: false });
  assert.equal(f.store.state.kid.pings, 1, "the code after the report ran");
  const report = one(f.log.reports);
  assert.equal(summary(report), "kid ping | Reducer | 1 | /kid");
  assert.deepEqual(report.fields, [["pings", "0"]]);
  assert.ok(report.file.endsWith("bugs.test.ts"), `file ${report.file}`);
  assert.equal(report.place?.sequence, 0);
  assert.equal(report.place?.component, f.kid.instance);
});

test("reports name the component whose code made them", () => {
  const f = fixture();
  f.store.dispatchOrThrow(f.tree, { kind: "tree.inline", before: true, kid: true, after: true });
  f.store.dispatchOrThrow(f.tree, { kind: "tree.queue", action: "kid.guarded" });
  f.store.dispatchOrThrow(f.tree, { kind: "tree.queue", action: "kid.refuse" });
  f.store.dispatchOrThrow(f.tree, { kind: "tree.queue", action: "kid.shout" });
  assert.deepEqual(f.log.reports.map(summary), [
    // One execution: the parent, the child it called inline, the parent.
    "parent before | Reducer | 1 | /",
    "kid ping | Reducer | 1 | /kid",
    "parent after | Reducer | 1 | /",
    // Queued Actions refused at admission: the guard is the parent's code,
    // the enabling check the child's; both name the execution that queued
    // the Action.
    "guard refuses | Admission | 2 | /",
    "kid refuses | Admission | 3 | /kid",
    // The child's Output, lowered by the parent, in the child's execution.
    "lowered | Reducer | 5 | /",
  ]);
  assert.deepEqual(
    f.log.reports.map((r) => r.place?.sequence),
    [0, 1, 2, 3, 4, 5],
  );
  assert.equal(f.store.state.notes, 1);
});

test("a root action refused at admission names no execution", () => {
  const f = fixture();
  assert.deepEqual(f.store.dispatchTo(f.kid, { kind: "kid.refuse" }), {
    ok: true,
    outcome: "disabled",
  });
  assert.equal(summary(one(f.log.reports)), "kid refuses | Admission | None | /kid");
});

// Everything observers see, in order: starts and reports.
function orderObserver(order: string[]): Observer {
  return {
    actionStart: (e) => order.push(`start ${e.kind}`),
    effectStart: (e) => order.push(`start ${e.kind}`),
    bug: (r) => order.push(`bug ${r.message}`),
  };
}

test("a handler report keeps its order around a synchronous dispatch", () => {
  const f = fixture();
  const order: string[] = [];
  f.store.addObserver(orderObserver(order));
  f.store.dispatchOrThrow(f.tree, { kind: "tree.fx" });
  assert.deepEqual(order, [
    "start tree.fx",
    "start tree.work",
    "bug handler before",
    "start tree.noted",
    "bug handler after",
  ]);
  assert.deepEqual(f.log.reports.map(summary), [
    "handler before | Handler | 2 | /",
    "handler after | Handler | 2 | /",
  ]);
});

test("an adapter report is placed in the event", () => {
  const f = fixture();
  assert.ok(f.sink.trySendTo(f.tree, pokes, { kind: "tree.poked" }).ok);
  f.store.drainEvents(4);
  assert.equal(summary(one(f.log.reports)), "adapter | Adapter | 1 | /");
});

test("reports made before a fault are kept", () => {
  const f = fixture();
  assert.ok(!f.store.dispatchTo(f.tree, { kind: "tree.crash" }).ok);
  assert.equal(summary(one(f.log.reports)), "about to crash | Reducer | 1 | /");
});

test("an observer report is placed", () => {
  const f = fixture();
  f.store.addObserver({
    actionStart: (e) => {
      if (e.kind === "tree.noted") bugCondition("observer");
    },
  });
  f.store.dispatchOrThrow(f.tree, { kind: "tree.noted" });
  assert.equal(summary(one(f.log.reports)), "observer | Observer(Start) | 1 | /");
});

test("the harness keeps reports without a place", () => {
  const h = new Harness();
  const { state } = h.reduce(kid, { pings: 0 }, { kind: "kid.ping", report: true });
  assert.equal(h.isEnabled(kid, state, { kind: "kid.refuse" }), false);
  assert.deepEqual(
    h.bugReports.map((r) => [r.message, r.place === undefined]),
    [
      ["kid ping", true],
      ["kid refuses", true],
    ],
  );
});

test("outside a store a report goes to the hook", async () => {
  const seen: string[] = [];
  setBugHook((r) => {
    if (r.place === undefined && r.message.startsWith("outside")) seen.push(r.message);
  });
  try {
    const helper = (n: number): number => {
      if (n === 0) {
        bugCondition("outside, from a helper");
        return 1;
      }
      return n;
    };
    assert.equal(helper(0), 1, "the fallback");
    // A Service's callback, outside any root input.
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        bugCondition("outside, from a Service callback");
        resolve();
      }, 0),
    );
  } finally {
    setBugHook(defaultBugHook);
  }
  assert.deepEqual(seen, ["outside, from a helper", "outside, from a Service callback"]);
});

test("a store run inside another keeps its reports apart", () => {
  // The outer Store's handler runs a whole inner Store, which reports too.
  let inner: readonly string[] = [];
  type Go = { readonly kind: "outer.go" };
  type Nest = { readonly kind: "outer.nest" };
  const outer = component<undefined>()({
    name: "outer",
    actions: message<Go>("outer.action"),
    effects: message<Nest>("outer.effect"),
    reduce: (ctx) => ctx.emitEffect({ kind: "outer.nest" }),
    handle() {
      bugCondition("outer before");
      const nested = fixture();
      nested.store.dispatchOrThrow(nested.tree, {
        kind: "tree.inline",
        before: true,
        kid: false,
        after: false,
      });
      inner = nested.log.messages;
      bugCondition("outer after");
    },
  });
  const registry = new Registry<undefined, undefined>();
  registry.root(outer);
  const p = registry.freezeOrThrow();
  const { inbox } = eventBus(p, { workerCapacity: 4 });
  const store = Store.createOrThrow(p, { state: undefined, services: undefined, inbox });
  const log = new BugLog();
  store.addObserver(log);
  store.dispatchOrThrow(p.resolveOrThrow(rootPath(outer)), { kind: "outer.go" });
  assert.deepEqual(inner, ["parent before"]);
  assert.deepEqual(log.messages, ["outer before", "outer after"]);
});

test("a test checks reports after the run", () => {
  const f = fixture();
  f.store.dispatchOrThrow(f.tree, { kind: "tree.noted" });
  f.log.assertNone();
  f.store.dispatchOrThrow(f.tree, { kind: "tree.inline", before: false, kid: true, after: false });
  f.log.assertMessages(["kid ping"]);
  assert.throws(() => f.log.assertNone(), /expected no bug reports, got 1: kid ping/);
  assert.throws(() => f.log.assertMessages([]), /expected bug reports \[\], got \[kid ping\]/);
});

test("a child that reports then panics keeps its report", () => {
  const f = fixture();
  assert.ok(!f.store.dispatchTo(f.tree, { kind: "tree.inline_crash" }).ok);
  assert.equal(one(f.log.reports).place?.path, "/kid");
});

test("an observer that reports then panics keeps the observed mount", () => {
  const f = fixture();
  f.store.addObserver({
    actionStart: (e) => {
      if (e.path === "/kid") {
        bugCondition("observer before panic");
        throw new Error("observer panic");
      }
    },
  });
  assert.ok(!f.store.dispatchTo(f.tree, { kind: "tree.queue", action: "kid.shout" }).ok);
  const place = one(f.log.reports).place;
  assert.ok(place);
  assert.deepEqual([phaseDebug(place.phase), place.path], ["Observer(Start)", "/kid"]);
});

test("an effect child's admission report names the effect", () => {
  const f = fixture();
  f.store.dispatchOrThrow(f.tree, { kind: "tree.fx_admission", refuse: false });
  f.store.dispatchOrThrow(f.tree, { kind: "tree.fx_admission", refuse: true });
  assert.deepEqual(f.log.reports.map(summary), [
    // The Effects were executions 2 and 5: the admission reports name them.
    "sync admission | Admission | 2 | /",
    "sync admission | Admission | 5 | /",
  ]);
  assert.equal(f.store.state.notes, 1, "only the admitted child ran");
});

test("a clock report is placed in the clock phase", () => {
  // Reports while the synchronous child starts: its fourth reading follows
  // the Store's anchor, the root Action and the Effect.
  let readings = 0;
  const clock: Clock = {
    now() {
      readings++;
      if (readings === 4) bugCondition("clock at child start");
      return 1000;
    },
  };
  const f = fixture(clock);
  f.store.dispatchOrThrow(f.tree, { kind: "tree.fx_admission", refuse: false });
  assert.deepEqual(f.log.reports.map(summary), [
    "sync admission | Admission | 2 | /",
    "clock at child start | Clock | None | /",
  ]);
});

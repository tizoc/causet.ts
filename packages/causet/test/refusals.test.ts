// Observers see every refused Action, wherever it was sent from, and every
// child's Action reduced inline (the Rust port's tests/refusals.rs, as the
// OCaml port has it).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  bugCondition,
  child,
  component,
  Debug,
  type ExecutionId,
  field,
  ManualClock,
  message,
  type Outcome,
  payloadAs,
  Registry,
  rootPath,
  Store,
} from "../src/index.ts";
import { phaseDebug } from "../src/observe.ts";
import {
  BugLog,
  type InstanceId,
  type Observer,
  type Phase,
  type RefusedBy,
  type SentFrom,
  sentExecution,
  TraceLog,
} from "../src/observers/index.ts";

function sentDebug(s: SentFrom): string {
  switch (s.kind) {
    case "root":
      return "Root";
    case "effect":
      return `Effect(${s.at})`;
    case "inline":
      return `Inline(${s.at})`;
    case "queued":
      return `Queued(causal ${s.origin.causal}, ordinal ${s.origin.emissionOrdinal}, lowering ${s.origin.loweringOrdinal})`;
  }
}

// Kid: refuses `kid.refuse`.
type KidAction = { readonly kind: "kid.add"; readonly n: number } | { readonly kind: "kid.refuse" };

const kidActions = message<KidAction>("kid.action", {
  debug: (a) => (a.kind === "kid.add" ? Debug.tuple("Add", [Debug.int(a.n)]) : "Refuse"),
});

const kid = component<number>()({
  name: "kid",
  actions: kidActions,
  isEnabled: (_, action) => action.kind !== "kid.refuse",
  reduce(ctx, action) {
    if (action.kind === "kid.add") ctx.update((n) => n + action.n);
  },
});

// Parent: sends to its kid inline or queued, and refuses `parent.refused`
// itself; its guard refuses an addition over 100.
interface ParentState {
  readonly kid: number;
  readonly outcomes: readonly Outcome[];
}

type ParentAction =
  | { readonly kind: "parent.inline"; readonly action: KidAction }
  | { readonly kind: "parent.queue"; readonly action: KidAction }
  | { readonly kind: "parent.poke" }
  | { readonly kind: "parent.refused" };

type ParentEffect = { readonly kind: "parent.poke" };
const kidSlot = child<ParentState>()("kid", kid);

const parent = component<ParentState>()({
  name: "parent",
  actions: message<ParentAction>("parent.action"),
  effects: message<ParentEffect>("parent.effect"),
  isEnabled: (_, action) => action.kind !== "parent.refused",
  reduce(ctx, action) {
    switch (action.kind) {
      case "parent.inline": {
        const outcome = ctx.reduceChild(kidSlot, action.action);
        ctx.update((s) => ({ ...s, outcomes: [...s.outcomes, outcome] }));
        break;
      }
      case "parent.queue":
        ctx.toChild(kidSlot, action.action);
        break;
      case "parent.poke":
        ctx.emitEffect({ kind: "parent.poke" });
        break;
      case "parent.refused":
        break;
    }
  },
  handle(ctx) {
    if (ctx.dispatch({ kind: "parent.refused" }) !== "disabled") {
      throw new Error("assertion failed: the refused dispatch should be Disabled");
    }
  },
  register(r) {
    r.child(kidSlot, {
      lens: field("kid"),
      guard: (_, action) => action.kind !== "kid.add" || !(action.n > 100),
    });
  },
});

function fixture() {
  const registry = new Registry<ParentState, undefined>();
  registry.root(parent);
  const proto = registry.freezeOrThrow();
  const { inbox } = eventBus(proto, { workerCapacity: 16 });
  const store = Store.createOrThrow(proto, {
    state: { kid: 0, outcomes: [] },
    services: undefined,
    inbox,
    clock: new ManualClock(1_000),
  });
  const log = new TraceLog();
  store.addObserver(log);
  return { store, proto, parent: proto.resolveOrThrow(rootPath(parent)), log };
}

type Fixture = ReturnType<typeof fixture>;

function send(f: Fixture, action: ParentAction): string {
  const r = f.store.dispatchTo(f.parent, action);
  assert.ok(r.ok, "the dispatch ran");
  return r.outcome;
}

// The last root execution's ID.
function lastRoot(f: { log: TraceLog }): ExecutionId {
  const root = [...f.log.entries].reverse().find((e) => e.depth === 1);
  assert.ok(root);
  return root.id;
}

const refusals = (f: Fixture): string[] =>
  f.log.refusals.map((r) => `(${r.path}, ${r.kind}, ${r.by}, ${sentDebug(r.sent)})`);

const add = (n: number): KidAction => ({ kind: "kid.add", n });
const refuse: KidAction = { kind: "kid.refuse" };

describe("refusals", () => {
  test("a refused root action is told with no execution", () => {
    const f = fixture();
    assert.equal(send(f, { kind: "parent.refused" }), "disabled");
    assert.equal(f.log.entries.length, 0);
    assert.deepEqual(refusals(f), ["(/, parent.refused, component, Root)"]);
  });

  test("a refused queued action is told with its origin", () => {
    const f = fixture();
    send(f, { kind: "parent.queue", action: refuse });
    const sender = lastRoot(f);
    send(f, { kind: "parent.queue", action: add(500) });
    const second = lastRoot(f);
    const [first, guarded] = f.log.refusals;
    assert.ok(first && guarded && f.log.refusals.length === 2);
    assert.deepEqual([first.path, first.kind, first.by], ["/kid", "kid.refuse", "component"]);
    assert.ok(first.sent.kind === "queued", "queued");
    assert.deepEqual([first.sent.origin.causal, first.sent.origin.emissionOrdinal], [sender, 0]);
    assert.equal(guarded.by, "guard");
    assert.equal(sentExecution(guarded.sent), second, "guarded from");
    // Still no execution of their own: only the two parents ran.
    assert.equal(f.log.entries.length, 2);
    assert.equal(f.store.state.kid, 0);
  });

  test("a refused inline action is told within its parent", () => {
    const f = fixture();
    send(f, { kind: "parent.inline", action: refuse });
    const first = lastRoot(f);
    send(f, { kind: "parent.inline", action: add(500) });
    const second = lastRoot(f);
    assert.deepEqual(refusals(f), [
      `(/kid, kid.refuse, component, Inline(${first}))`,
      `(/kid, kid.add, guard, Inline(${second}))`,
    ]);
    assert.deepEqual(f.store.state.outcomes, ["refused", "refused"]);
    assert.equal(f.log.inline.length, 0, "nothing reduced inline");
  });

  test("a refused effect dispatch is told from its effect", () => {
    const f = fixture();
    send(f, { kind: "parent.poke" });
    const effect = f.log.entries.find((e) => e.category === "effect");
    assert.ok(effect);
    assert.deepEqual(refusals(f), [`(/, parent.refused, component, Effect(${effect.id}))`]);
  });

  test("an inline action is told within its parent with its payload", () => {
    const payloads: string[] = [];
    const f = fixture();
    f.store.addObserver({
      inlineAction(call, payload) {
        const action = payloadAs(payload, kidActions);
        assert.ok(action);
        payloads.push(`${call.path} ${call.kind} ${kidActions.debug(action)}`);
      },
    });
    send(f, { kind: "parent.inline", action: add(2) });
    const parentId = lastRoot(f);
    assert.deepEqual(
      f.log.inline.map((i) => [i.path, i.kind, i.within]),
      [["/kid", "kid.add", parentId]],
    );
    assert.deepEqual(payloads, ["/kid kid.add Add(2)"]);
    // An inline call, so no execution of its own; and a queued one is no inline call.
    assert.equal(f.log.entries.length, 1);
    send(f, { kind: "parent.queue", action: add(3) });
    assert.equal(f.log.inline.length, 1, "still one inline call");
    assert.equal(f.store.state.kid, 5);
  });

  // A throw in either callback faults the Store at its boundary, naming the
  // execution that sent the Action.
  test("a panic in either callback faults at its boundary", () => {
    const faults = (action: ParentAction): Array<[string, ExecutionId | undefined]> => {
      const seen: Array<[string, ExecutionId | undefined]> = [];
      const f = fixture();
      f.store.addObserver({
        actionRefused: () => {
          throw new Error("refused");
        },
        inlineAction: () => {
          throw new Error("inline");
        },
        fault: (fault) => seen.push([phaseDebug(fault.phase), fault.at]),
      });
      const r = f.store.dispatchTo(f.parent, action);
      assert.ok(!r.ok && r.error.kind === "faulted", "the Store faults");
      return seen;
    };
    assert.deepEqual(faults({ kind: "parent.refused" }), [["Observer(Refused)", undefined]]);
    const inline = faults({ kind: "parent.inline", action: add(1) });
    assert.deepEqual(
      inline.map(([p, at]) => [p, at !== undefined]),
      [["Observer(Inline)", true]],
    );
    const queued = faults({ kind: "parent.queue", action: refuse });
    assert.deepEqual(
      queued.map(([p, at]) => [p, at !== undefined]),
      [["Observer(Refused)", true]],
    );
  });

  test("a refusal and an inline call carry their mount, type and time", () => {
    const f = fixture();
    send(f, { kind: "parent.queue", action: refuse });
    const sender = lastRoot(f);
    send(f, { kind: "parent.inline", action: add(1) });
    const kidMount = f.proto.resolveOrThrow(rootPath(parent).child(kidSlot));
    // Checked when its turn came: right after its sender, at its time.
    assert.equal(f.log.refusals.length, 1);
    assert.equal(f.log.refusals[0]?.time, f.log.entries.find((e) => e.id === sender)?.time);
    // An inline call is told at its parent's time.
    const parentId = lastRoot(f);
    const parentAt = f.log.entries.find((e) => e.id === parentId)?.time;
    assert.equal(f.log.inline.length, 1);
    assert.deepEqual([f.log.inline[0]?.within, f.log.inline[0]?.time], [parentId, parentAt]);
    assert.notEqual(f.log.inline[0]?.time, parentId, "a time, not the parent's ID");
    const fields: Array<[InstanceId, string]> = [];
    f.store.addObserver({
      actionRefused: (r) => fields.push([r.instance, r.message]),
      inlineAction: (i) => fields.push([i.instance, i.message]),
    });
    send(f, { kind: "parent.queue", action: refuse });
    send(f, { kind: "parent.inline", action: add(1) });
    assert.deepEqual(fields, [
      [kidMount.instance, "kid.action"],
      [kidMount.instance, "kid.action"],
    ]);
  });
});

// Top, Mid and Leaf: inline calls two deep, a Leaf whose kind throws from
// 90 up, and a Top that catches a throw.
type LeafAction = { readonly kind: "leaf.go"; readonly n: number };

// Its kind is application code that throws from 90 up.
const leafActions = message<LeafAction>("leaf.action", {
  kind(a) {
    if (!(a.n < 90)) throw new Error("the kind callback failed");
    return "leaf.go";
  },
});

// Refuses 0 and every odd number from 91.
const leaf = component<number>()({
  name: "leaf",
  actions: leafActions,
  isEnabled: (_, a) => a.n !== 0 && !(a.n >= 91 && a.n % 2 === 1),
  reduce: (ctx, a) => ctx.update((n) => n + a.n),
});

interface MidState {
  readonly leaf: number;
}

type MidAction =
  | { readonly kind: "mid.inline"; readonly n: number }
  | { readonly kind: "mid.queue"; readonly n: number };
const leafSlot = child<MidState>()("leaf", leaf);

const mid = component<MidState>()({
  name: "mid",
  actions: message<MidAction>("mid.action"),
  reduce(ctx, action) {
    if (action.kind === "mid.inline") ctx.reduceChild(leafSlot, { kind: "leaf.go", n: action.n });
    else ctx.toChild(leafSlot, { kind: "leaf.go", n: action.n });
  },
  register: (r) => r.child(leafSlot, { lens: field("leaf") }),
});

interface TopState {
  readonly mid: MidState;
}

// What a reducer does after catching a throw.
type Then =
  | "nothing"
  /** Throws with its own text. */
  | "panic"
  /** Throws with the very text the observer threw with. */
  | "panicAlike"
  /** Throws a value that is not an error. */
  | "panicWithNumber";

type TopAction =
  | { readonly kind: "top.inline"; readonly n: number }
  | { readonly kind: "top.queue"; readonly n: number }
  /** Calls inline, catching any throw, then does `next`. */
  | { readonly kind: "top.catching"; readonly next: Then }
  | { readonly kind: "top.panic" };

const midSlot = child<TopState>()("mid", mid);

const top = component<TopState>()({
  name: "top",
  actions: message<TopAction>("top.action"),
  reduce(ctx, action) {
    switch (action.kind) {
      case "top.inline":
        ctx.reduceChild(midSlot, { kind: "mid.inline", n: action.n });
        break;
      case "top.queue":
        ctx.reduceChild(midSlot, { kind: "mid.queue", n: action.n });
        break;
      case "top.catching": {
        let caught = false;
        try {
          ctx.reduceChild(midSlot, { kind: "mid.inline", n: 1 });
        } catch {
          caught = true;
        }
        if (!caught) throw new Error("the observer did not panic");
        if (action.next === "panic") throw new Error("the reducer panics afterwards");
        if (action.next === "panicAlike") throw new Error("the observer panicked");
        if (action.next === "panicWithNumber") throw 2;
        break;
      }
      case "top.panic":
        throw new Error("the observer panicked");
    }
  },
  register: (r) => r.child(midSlot, { lens: field("mid") }),
});

function topStore() {
  const registry = new Registry<TopState, undefined>();
  registry.root(top);
  const proto = registry.freezeOrThrow();
  const { inbox } = eventBus(proto, { workerCapacity: 16 });
  const store = Store.createOrThrow(proto, {
    state: { mid: { leaf: 0 } },
    services: undefined,
    inbox,
    clock: new ManualClock(1_000),
  });
  return { store, top: proto.resolveOrThrow(rootPath(top)) };
}

// Records faults; throws in `inlineAction` if told to.
function watcher(
  faults: Array<[Phase, ExecutionId | undefined, string]>,
  panics?: "text" | "number",
): Observer {
  return {
    inlineAction() {
      if (panics === "text") throw new Error("the observer panicked");
      if (panics === "number") throw 1;
    },
    fault: (fault) => faults.push([fault.phase, fault.at, fault.message]),
  };
}

function traced(store: Store<TopState, undefined>): TraceLog {
  const log = new TraceLog();
  store.addObserver(log);
  return log;
}

// The first fault's phase and message, after `actions`, with an observer
// that throws with `panics`.
function firstFault(panics: "text" | "number", actions: TopAction[]): [string, string] {
  const { store, top: t } = topStore();
  const seen: Array<[Phase, ExecutionId | undefined, string]> = [];
  store.addObserver(watcher(seen, panics));
  for (const action of actions) store.dispatchTo(t, action);
  const [first] = seen;
  assert.ok(first, "a fault seen");
  return [phaseDebug(first[0]), first[2]];
}

describe("inline two deep", () => {
  test("inline calls two deep are told within the root execution", () => {
    const { store, top: t } = topStore();
    const trace = traced(store);
    store.dispatchOrThrow(t, { kind: "top.inline", n: 2 });
    store.dispatchOrThrow(t, { kind: "top.inline", n: 0 });
    const [first, second] = trace.entries;
    assert.ok(first && second && trace.entries.length === 2);
    assert.deepEqual(
      trace.inline.map((i) => [i.path, i.kind, i.within]),
      [
        ["/mid", "mid.inline", first.id],
        ["/mid/leaf", "leaf.go", first.id],
        ["/mid", "mid.inline", second.id],
      ],
    );
    assert.deepEqual(
      trace.refusals.map((r): [string, RefusedBy, string] => [r.path, r.by, sentDebug(r.sent)]),
      [["/mid/leaf", "component", `Inline(${second.id})`]],
    );
    assert.equal(store.state.mid.leaf, 2);
  });

  // A refused Action's kind is read only to tell an observer of it, and an
  // inline Action's only to tell one of the call: with none, a kind that
  // throws changes nothing.
  test("with no observer a kind is not read to tell one", () => {
    const { store, top: t } = topStore();
    // Admitted inline, refused inline, refused queued.
    for (const action of [
      { kind: "top.inline", n: 90 },
      { kind: "top.inline", n: 91 },
      { kind: "top.queue", n: 93 },
    ] as const) {
      assert.deepEqual(store.dispatchTo(t, action), { ok: true, outcome: "executed" });
    }
    assert.equal(store.state.mid.leaf, 90);
  });

  // With an observer, reading the kind is part of telling it: a kind that
  // throws faults the Store as that observer boundary's fault.
  test("with an observer a kind that panics faults at its boundary", () => {
    const faults = (action: TopAction): [string, boolean] => {
      const { store, top: t } = topStore();
      const seen: Array<[Phase, ExecutionId | undefined, string]> = [];
      const trace = traced(store);
      store.addObserver(watcher(seen));
      assert.ok(!store.dispatchTo(t, action).ok, "faulted");
      const root = trace.entries[0]?.id;
      const [first] = seen;
      assert.ok(first, "a fault seen");
      return [phaseDebug(first[0]), first[1] === root];
    };
    assert.deepEqual(
      faults({ kind: "top.inline", n: 90 }),
      ["Observer(Inline)", true],
      "admitted inline",
    );
    assert.deepEqual(
      faults({ kind: "top.inline", n: 91 }),
      ["Observer(Refused)", true],
      "refused inline",
    );
    // Queued by Mid, inline within the root execution: its refusal names
    // that execution too.
    assert.deepEqual(
      faults({ kind: "top.queue", n: 93 }),
      ["Observer(Refused)", true],
      "refused queued",
    );
  });

  // A reducer that catches an observer's throw swallows it, as it would any
  // throw; a later fault is then placed where it happens, not at the
  // observer, whatever was thrown.
  for (const [then, message] of [
    ["panic", "the reducer panics afterwards"],
    ["panicAlike", "the observer panicked"],
    // A value that is not an error is printed, as the OCaml port prints any
    // exception, where Rust words an unknown payload "panic".
    ["panicWithNumber", "2"],
  ] as const) {
    test(`an observer panic a reducer catches leaves no stale place: then ${then}`, () => {
      const panics = then === "panicWithNumber" ? "number" : "text";
      assert.deepEqual(firstFault(panics, [{ kind: "top.catching", next: then }]), [
        "Reducer",
        message,
      ]);
    });
  }

  test("an observer panic a reducer catches leaves no stale place: swallowed, then a later fault", () => {
    // A later root input faulting with the very same text as the observer's
    // is placed at its reducer.
    const [phase] = firstFault("text", [
      { kind: "top.catching", next: "nothing" },
      { kind: "top.panic" },
    ]);
    assert.equal(phase, "Reducer");
  });

  for (const [panics, message] of [
    ["text", "the observer panicked"],
    ["number", "1"],
  ] as const) {
    test(`an observer panic a reducer catches leaves no stale place: uncaught ${panics}`, () => {
      assert.deepEqual(firstFault(panics, [{ kind: "top.inline", n: 1 }]), [
        "Observer(Inline)",
        message,
      ]);
    });
  }

  // A bug an observer reports while told of an inline call or a refusal is
  // placed at that boundary, in the execution that sent the Action, at the
  // child's mount.
  test("a bug an observer reports is placed at its boundary", () => {
    const { store, top: t } = topStore();
    const trace = traced(store);
    const bugs = new BugLog();
    store.addObserver(bugs);
    store.addObserver({
      inlineAction: () => bugCondition("seen inline"),
      actionRefused: () => bugCondition("seen refused"),
    });
    store.dispatchOrThrow(t, { kind: "top.queue", n: 0 });
    const root = trace.entries[0]?.id;
    assert.deepEqual(
      bugs.reports.map((r) => [
        r.message,
        r.place && phaseDebug(r.place.phase),
        r.place?.at,
        r.place?.path,
      ]),
      [
        ["seen inline", "Observer(Inline)", root, "/mid"],
        ["seen refused", "Observer(Refused)", root, "/mid/leaf"],
      ],
    );
  });
});

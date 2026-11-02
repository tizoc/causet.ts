// Port of the Rust tests/scheduling_order.rs (and the OCaml port's).
//
// The order work runs in, and the metadata each execution carries: one FIFO
// per execution, mixing Actions and Effects in emission order; fresh,
// globally linked metadata for each item; an Effect's dispatched Action
// completing before the outer FIFO resumes; Output lowering keeping emission
// order; refused items keeping their reserved emission ordinals; a child
// Action starting its own causal sequence. The observer tests at the end
// check that lifecycle observers wrap their handlers only, that a refused
// Action reaches none of them, that `actionSettled` runs after the whole
// queued FIFO, and that observers run in the order added until
// `clearObservers` removes them.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import { child, component, message, Registry, rootPath, Store } from "../src/index.ts";
import {
  type Execution,
  type InstanceId,
  type Observer,
  type TraceEntry,
  TraceLog,
} from "../src/observers/index.ts";

type TestAction =
  | { readonly kind: "test.root_mixed" }
  | { readonly kind: "test.followup" }
  | { readonly kind: "test.root_nested" }
  | { readonly kind: "test.root_component_fanout" }
  | { readonly kind: "test.root_disabled_gap" }
  | { readonly kind: "test.root_child_effect" }
  | { readonly kind: "test.child_emits_effect" }
  | { readonly kind: "test.nested" }
  | { readonly kind: "test.outer_queued" }
  /** Refused by the root. */
  | { readonly kind: "test.disabled" };

type TestEffect =
  | { readonly kind: "test.first" }
  | { readonly kind: "test.second" }
  | { readonly kind: "test.dispatch_nested" };

const testActions = message<TestAction>("test.action");
const testEffects = message<TestEffect>("test.effect");

// The component mounted at /kid. `emit` is what the root asks of it inline:
// emit an Action, an Output and an Effect.
type KidAction = { readonly kind: "kid.emit" } | { readonly kind: "kid.followup" };
type KidEffect = { readonly kind: "kid.second" };
type KidOutput = { readonly kind: "kid.fanout" };

interface KidService {
  handled: number;
}

const kid = component<undefined, KidService>()({
  name: "kid",
  actions: message<KidAction>("kid.action"),
  effects: message<KidEffect>("kid.effect"),
  outputs: message<KidOutput>("kid.output"),
  reduce(ctx, action) {
    if (action.kind === "kid.emit") {
      // An Action, an Output and an Effect, in that order.
      ctx.emitAction({ kind: "kid.followup" });
      ctx.emitOutput({ kind: "kid.fanout" });
      ctx.emitEffect({ kind: "kid.second" });
    }
  },
  handle(ctx) {
    ctx.service.handled++;
  },
});

interface TestState {
  readonly reductions: number;
  readonly kid: undefined;
}

interface TestService {
  handledEffects: number;
  readonly stateReductionsSeen: number[];
  readonly kidService: KidService;
}

const kidSlot = child<TestState>()("kid", kid);
const a = (kind: TestAction["kind"]): TestAction => ({ kind }) as TestAction;

const testRoot = component<TestState, TestService>()({
  name: "test_root",
  actions: testActions,
  effects: testEffects,
  isEnabled: (_, action) => action.kind !== "test.disabled",
  reduce(ctx, action) {
    ctx.update((s) => ({ ...s, reductions: s.reductions + 1 }));
    switch (action.kind) {
      case "test.root_mixed":
        ctx.emitEffect({ kind: "test.first" });
        ctx.emitAction(a("test.followup"));
        ctx.emitEffect({ kind: "test.second" });
        break;
      case "test.root_nested":
        ctx.emitEffect({ kind: "test.dispatch_nested" });
        ctx.emitAction(a("test.outer_queued"));
        break;
      case "test.root_component_fanout":
        ctx.reduceChild(kidSlot, { kind: "kid.emit" });
        break;
      case "test.root_disabled_gap":
        ctx.emitAction(a("test.disabled"));
        ctx.emitEffect({ kind: "test.second" });
        break;
      case "test.root_child_effect":
        ctx.emitAction(a("test.child_emits_effect"));
        break;
      case "test.child_emits_effect":
        ctx.emitEffect({ kind: "test.second" });
        break;
      default:
        break;
    }
  },
  handle(ctx, effect) {
    const s = ctx.state;
    if (s === undefined) throw new Error("root State");
    const service = ctx.service;
    service.handledEffects++;
    service.stateReductionsSeen.push(s.reductions);
    if (effect.kind === "test.dispatch_nested" && ctx.dispatch(a("test.nested")) !== "executed") {
      throw new Error("Nested was refused");
    }
  },
  register(r) {
    r.child(kidSlot, {
      lens: { get: (s) => s.kid, set: (s, kid) => ({ ...s, kid }) },
      service: (svc) => svc.kidService,
      // Lowers the kid's Output into the root's Actions.
      onOutput(_, port) {
        port.emitAction(a("test.nested"));
        port.emitAction(a("test.outer_queued"));
      },
    });
  },
});

interface Fixture {
  readonly store: Store<TestState, TestService>;
  readonly log: TraceLog;
  readonly root: ReturnType<typeof resolveRoot>;
  readonly rootInstance: InstanceId;
  readonly kidInstance: InstanceId;
}

function resolveRoot(registry: ReturnType<Registry<TestState, TestService>["freezeOrThrow"]>) {
  return registry.resolveOrThrow(rootPath(testRoot));
}

function makeStore(): Fixture {
  const registry = new Registry<TestState, TestService>();
  registry.root(testRoot);
  const p = registry.freezeOrThrow();
  const { inbox } = eventBus(p, { workerCapacity: 4 });
  const store = Store.createOrThrow(p, {
    state: { reductions: 0, kid: undefined },
    services: { handledEffects: 0, stateReductionsSeen: [], kidService: { handled: 0 } },
    inbox,
  });
  const log = new TraceLog();
  store.addObserver(log);
  const root = resolveRoot(p);
  const kidMount = p.resolveOrThrow(rootPath(testRoot).child(kidSlot));
  return { store, log, root, rootInstance: root.instance, kidInstance: kidMount.instance };
}

const cat = { action: "A", effect: "E", event: "V" } as const;
const order = (f: Fixture): string[] => f.log.entries.map((e) => `${cat[e.category]} ${e.kind}`);

// (causal, component, emission ordinal, lowering ordinal); a root input has
// no origin and is self-caused.
function provenance(e: TraceEntry): [number, InstanceId | undefined, number, number] {
  return e.origin === undefined
    ? [e.causal, undefined, 0, 0]
    : [e.origin.causal, e.origin.component, e.origin.emissionOrdinal, e.origin.loweringOrdinal];
}

const causeAndOrdinal = (e: TraceEntry): [number, number] => {
  const [c, , o] = provenance(e);
  return [c, o];
};

function dispatch(f: Fixture, kind: TestAction["kind"]): void {
  assert.deepEqual(f.store.dispatchTo(f.root, a(kind)), { ok: true, outcome: "executed" });
}

describe("scheduling order", () => {
  test("typed dispatcher preserves one mixed FIFO", () => {
    const f = makeStore();
    dispatch(f, "test.root_mixed");
    assert.deepEqual(order(f), [
      "A test.root_mixed",
      "E test.first",
      "A test.followup",
      "E test.second",
    ]);
    assert.equal(f.store.state.reductions, 2);
    assert.equal(f.store.services.handledEffects, 2);
  });

  test("typed items receive fresh globally linked metadata", () => {
    const f = makeStore();
    dispatch(f, "test.root_mixed");
    const executions = f.log.entries;
    assert.equal(executions.length, 4);
    assert.deepEqual(
      executions.map((e) => e.depth),
      [1, 2, 2, 2],
    );
    for (let i = 1; i < executions.length; i++) {
      // IDs count executions, in the order they start.
      assert.equal(executions[i]?.id, (executions[i - 1]?.id ?? 0) + 1);
    }
    const root = executions[0] as TraceEntry;
    assert.equal(root.causal, root.id, "root is self-caused");
    assert.deepEqual(provenance(root), [root.id, undefined, 0, 0]);
    assert.deepEqual(executions.slice(1).map(provenance), [
      [root.id, f.rootInstance, 0, 0],
      [root.id, f.rootInstance, 1, 0],
      [root.id, f.rootInstance, 2, 0],
    ]);
  });

  test("pooled dispatcher resets each root emission sequence", () => {
    const f = makeStore();
    dispatch(f, "test.root_mixed");
    dispatch(f, "test.root_mixed");
    const [root, ...rest] = f.log.entries.slice(4) as [TraceEntry, ...TraceEntry[]];
    assert.equal(root.causal, root.id);
    assert.equal(root.origin, undefined);
    assert.deepEqual(rest.map(causeAndOrdinal), [
      [root.id, 0],
      [root.id, 1],
      [root.id, 2],
    ]);
  });

  test("effect-dispatched action completes before outer FIFO resumes", () => {
    const f = makeStore();
    dispatch(f, "test.root_nested");
    const executions = f.log.entries;
    assert.deepEqual(
      executions.map((e) => `${cat[e.category]} ${e.kind} ${e.depth}`),
      [
        "A test.root_nested 1",
        "E test.dispatch_nested 2",
        "A test.nested 3",
        "A test.outer_queued 2",
      ],
    );
    assert.equal(f.store.state.reductions, 3);
    assert.equal(f.store.services.handledEffects, 1);
    assert.deepEqual(f.store.services.stateReductionsSeen, [1]);
    const [root, eff, nested, outer] = executions as [
      TraceEntry,
      TraceEntry,
      TraceEntry,
      TraceEntry,
    ];
    assert.equal(root.causal, root.id);
    assert.deepEqual(causeAndOrdinal(eff), [root.id, 0]);
    assert.deepEqual(causeAndOrdinal(nested), [eff.id, 0]);
    assert.deepEqual(causeAndOrdinal(outer), [root.id, 1]);
    // It runs right after the nested Action, which did not cause it.
    assert.equal(outer.id, nested.id + 1);
    assert.notEqual(outer.causal, nested.id);
  });

  test("component output fanout retains one emission and lowering order", () => {
    const f = makeStore();
    dispatch(f, "test.root_component_fanout");
    const [root, ...rest] = f.log.entries as [TraceEntry, ...TraceEntry[]];
    assert.equal(rest.length, 4);
    assert.equal(root.causal, root.id);
    assert.deepEqual(
      rest.map((e) => `${cat[e.category]} ${e.kind} ${e.path}`),
      ["A kid.followup /kid", "A test.nested /", "A test.outer_queued /", "E kid.second /kid"],
    );
    assert.deepEqual(rest.map(provenance), [
      [root.id, f.kidInstance, 0, 0],
      [root.id, f.kidInstance, 1, 0],
      [root.id, f.kidInstance, 1, 1],
      [root.id, f.kidInstance, 2, 0],
    ]);
    assert.equal(f.store.services.kidService.handled, 1);
  });

  test("drain: disabled item keeps its reserved emission gap", () => {
    const f = makeStore();
    dispatch(f, "test.root_disabled_gap");
    const [root, enabledEffect] = f.log.entries as [TraceEntry, TraceEntry];
    assert.equal(f.log.entries.length, 2, "the disabled Action allocates no execution metadata");
    assert.equal(`${cat[enabledEffect.category]} ${enabledEffect.kind}`, "E test.second");
    // The refused Action took no ID.
    assert.equal(enabledEffect.id, root.id + 1);
    assert.equal(enabledEffect.causal, root.id);
    assert.equal(provenance(enabledEffect)[2], 1, "the ordinal keeps the gap");
  });

  test("child action starts a fresh causal emission sequence", () => {
    const f = makeStore();
    dispatch(f, "test.root_child_effect");
    const [root, childAction, eff] = f.log.entries as [TraceEntry, TraceEntry, TraceEntry];
    assert.equal(f.log.entries.length, 3);
    assert.deepEqual(causeAndOrdinal(childAction), [root.id, 0]);
    assert.deepEqual(causeAndOrdinal(eff), [childAction.id, 0]);
  });

  test("disabled action invokes no lifecycle observer", () => {
    const f = makeStore();
    assert.deepEqual(f.store.dispatchTo(f.root, a("test.disabled")), {
      ok: true,
      outcome: "disabled",
    });
    assert.equal(f.log.entries.length, 0);
  });
});

// Every lifecycle callback, in order, with the execution's kind and ID.
function lifecycleObserver(seen: Array<[string, string, number]>): Observer {
  const push = (call: string) => (e: Execution) => {
    seen.push([call, e.kind, e.meta.id]);
  };
  return {
    actionStart: push("action_start"),
    actionFinish: push("action_finish"),
    actionSettled: push("action_settled"),
    effectStart: push("effect_start"),
    effectFinish: push("effect_finish"),
  };
}

describe("observers", () => {
  test("lifecycle observers wrap only their typed handlers", () => {
    const f = makeStore();
    const seen: Array<[string, string, number]> = [];
    f.store.addObserver(lifecycleObserver(seen));
    dispatch(f, "test.root_mixed");
    assert.deepEqual(
      seen.map(([call, kind]) => `${call} ${kind}`),
      [
        "action_start test.root_mixed",
        "action_finish test.root_mixed",
        "effect_start test.first",
        "effect_finish test.first",
        "action_start test.followup",
        "action_finish test.followup",
        "action_settled test.followup",
        "effect_start test.second",
        "effect_finish test.second",
        "action_settled test.root_mixed",
      ],
    );
    // Each pair of callbacks names one execution.
    for (let i = 1; i < seen.length; i++) {
      const [start, , first] = seen[i - 1] as [string, string, number];
      const [finish, , second] = seen[i] as [string, string, number];
      if (start.endsWith("_start") && finish.endsWith("_finish")) assert.equal(first, second);
    }
  });

  test("action_settled runs after the entire queued FIFO", () => {
    const f = makeStore();
    const seen: Array<[string, string, number]> = [];
    f.store.addObserver(lifecycleObserver(seen));
    dispatch(f, "test.root_mixed");
    const idOf = (kind: string): number => {
      const e = f.log.entries.find((x) => x.kind === kind);
      assert.ok(e, "executed");
      return e.id;
    };
    assert.deepEqual(
      seen.filter(([call]) => call === "action_settled").map(([, , id]) => id),
      [idOf("test.followup"), idOf("test.root_mixed")],
    );
    // Observers have no State or Service authority; the test reads the
    // Service afterwards. Both Effects ran before the root settled:
    assert.equal(f.store.services.handledEffects, 2);
  });

  test("additive observers run in order and clear removes them", () => {
    const f = makeStore();
    let calls: string[] = [];
    const named = (name: string): Observer => ({ actionStart: () => calls.push(name) });
    f.store.addObserver(named("first"));
    f.store.addObserver(named("second"));
    dispatch(f, "test.followup");
    assert.deepEqual(calls, ["first", "second"]);

    calls = [];
    f.store.clearObservers();
    f.store.addObserver(named("replacement"));
    dispatch(f, "test.followup");
    assert.deepEqual(calls, ["replacement"]);

    calls = [];
    f.store.clearObservers();
    dispatch(f, "test.followup");
    assert.deepEqual(calls, []);
  });
});

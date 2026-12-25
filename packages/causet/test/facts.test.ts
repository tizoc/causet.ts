// Facts: what a component is told about the rest of the application. Its
// parent's slot computes them from its own State, for each Action, just
// before the reducer runs, whatever route the Action took (the Rust port's
// tests/facts.rs).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  type AnyComponent,
  bugCondition,
  child,
  component,
  Debug,
  type DispatchResult,
  field,
  Harness,
  ManualClock,
  message,
  optionalLens,
  problemMessage,
  Registry,
  rootPath,
  Store,
} from "../src/index.ts";
import { phaseDebug } from "../src/observe.ts";
import { BugLog, type Observer, TraceLog } from "../src/observers/index.ts";

/** What the worker is told: the application's limit, and what the slot saw of the Action. */
interface Limits {
  readonly limit: number;
  readonly asked: number;
}

type WorkerAction =
  | { readonly kind: "worker.take"; readonly n: number }
  /** Reports an Output, then queues a take: the limit is raised in between. */
  | { readonly kind: "worker.take_after_raise"; readonly n: number }
  | { readonly kind: "worker.take_from_effect"; readonly n: number }
  | { readonly kind: "worker.refused" }
  /** The slot's function reports a bug. */
  | { readonly kind: "worker.bad_facts" }
  /** The slot's function throws. */
  | { readonly kind: "worker.panicking_facts" };
type TakeEffect = { readonly kind: "worker.effect"; readonly n: number };
type Raise = { readonly kind: "worker.raise" };
type Asked = { readonly kind: "worker.asked"; readonly n: number };

const take = (n: number): WorkerAction => ({ kind: "worker.take", n });
const asked = message<Asked>("worker.asked");

/** The facts each reducer read, oldest first. */
type WorkerState = readonly Limits[];

const worker = component<WorkerState, undefined, Limits>()({
  name: "worker",
  actions: message<WorkerAction>("worker.action"),
  effects: message<TakeEffect>("worker.effect"),
  outputs: message<Raise>("worker.raise"),
  readsFacts: true,
  isEnabled: (_, action) => action.kind !== "worker.refused",
  reduce(ctx, action) {
    const facts = ctx.facts;
    ctx.update((seen) => [...seen, facts]);
    if (action.kind === "worker.take_after_raise") {
      ctx.emitOutput({ kind: "worker.raise" });
      ctx.emitAction(take(action.n));
    } else if (action.kind === "worker.take_from_effect") {
      ctx.emitEffect({ kind: "worker.effect", n: action.n });
    }
  },
  handle(ctx, { n }) {
    ctx.dispatch(take(n));
  },
  register(r) {
    r.event(asked, ({ n }, port) => port.emitAction(take(n)));
  },
});

interface AppState {
  readonly limit: number;
  readonly worker: WorkerState;
  /** Absent until created. */
  readonly spare?: WorkerState;
  /** An inline call the reducer caught a throw of. */
  readonly caught: boolean;
}

const empty: AppState = { limit: 0, worker: [], caught: false };

type AppAction =
  | { readonly kind: "app.raise" }
  /** Raises the limit, then calls the worker inline. */
  | { readonly kind: "app.raise_and_call"; readonly n: number }
  /** Queues a call to the worker, with the limit raised in between. */
  | { readonly kind: "app.send"; readonly n: number }
  /** Calls the worker inline with an Action whose facts go wrong. */
  | { readonly kind: "app.call_bad" }
  | { readonly kind: "app.call_panicking" }
  /** The same, and carries on. */
  | { readonly kind: "app.catch_panicking" };

const appAction = message<AppAction>("app.action");
const workerSlot = child<AppState>()("worker", worker);
const spareSlot = child<AppState>()("spare", worker);

function limits(app: AppState, action: WorkerAction): Limits {
  switch (action.kind) {
    case "worker.refused":
      throw new Error("facts computed for a refused Action");
    case "worker.bad_facts":
      bugCondition("odd facts");
      return { limit: app.limit, asked: 0 };
    case "worker.panicking_facts":
      throw new Error("no facts");
    default:
      return { limit: app.limit, asked: action.n };
  }
}

const app = component<AppState>()({
  name: "app",
  actions: appAction,
  reduce(ctx, action) {
    const raise = () => ctx.update((s) => ({ ...s, limit: s.limit + 1 }));
    switch (action.kind) {
      case "app.raise":
        raise();
        break;
      case "app.raise_and_call":
        raise();
        assert.equal(ctx.reduceChild(workerSlot, take(action.n)), "reduced");
        assert.equal(ctx.reduceChild(workerSlot, { kind: "worker.refused" }), "refused");
        break;
      case "app.send":
        ctx.emitAction({ kind: "app.raise" });
        ctx.toChild(workerSlot, take(action.n));
        break;
      case "app.call_bad":
        ctx.reduceChild(workerSlot, { kind: "worker.bad_facts" });
        break;
      case "app.call_panicking":
        ctx.reduceChild(workerSlot, { kind: "worker.panicking_facts" });
        break;
      case "app.catch_panicking": {
        let caught = false;
        try {
          ctx.reduceChild(workerSlot, { kind: "worker.panicking_facts" });
        } catch {
          caught = true;
        }
        ctx.update((s) => ({ ...s, caught }));
      }
    }
  },
  register(r) {
    r.child(workerSlot, {
      lens: field("worker"),
      service: (s) => s,
      facts: limits,
      onOutput: (_, port) => port.emitAction({ kind: "app.raise" }),
    });
    r.child(spareSlot, {
      lens: optionalLens(
        (s) => s.spare,
        (s, spare) => ({ ...s, spare }),
      ),
      service: (s) => s,
      facts: limits,
      onOutput: (_, port) => port.emitAction({ kind: "app.raise" }),
    });
  },
});

function fixture() {
  const { store, sink } = Store.startOrThrow(app, {
    state: empty,
    services: undefined,
    clock: new ManualClock(1_000),
  });
  const appMount = store.mountOrThrow(rootPath(app));
  const workerMount = store.mountOrThrow(rootPath(app).child(workerSlot));
  return {
    store,
    sink,
    workerMount,
    worker: (action: WorkerAction) => store.dispatchTo(workerMount, action),
    app: (action: AppAction) => store.dispatchTo(appMount, action),
    /** The `[limit, asked]` each of the worker's reducers read. */
    seen: () => store.state.worker.map((l) => [l.limit, l.asked]),
  };
}

const executed: DispatchResult = { ok: true, outcome: "executed" };
const disabled: DispatchResult = { ok: true, outcome: "disabled" };
const faulted = (message: string): DispatchResult => ({
  ok: false,
  error: { kind: "faulted", message },
});

describe("facts", () => {
  test("every route reads facts computed as its reducer runs", () => {
    const f = fixture();
    assert.deepEqual(f.worker(take(1)), executed); // from outside
    assert.deepEqual(f.app({ kind: "app.send", n: 2 }), executed); // queued by the parent, the limit raised since
    assert.deepEqual(f.app({ kind: "app.raise_and_call", n: 3 }), executed); // inline, after the parent's own change
    assert.ok(f.sink.trySendTo(f.workerMount, asked, { kind: "worker.asked", n: 4 }).ok);
    assert.deepEqual(f.store.drainEvents(8), { ok: true, delivered: 1 }); // adapted from an Event
    assert.deepEqual(f.worker({ kind: "worker.take_from_effect", n: 5 }), executed); // from its Effect
    assert.deepEqual(f.seen(), [
      [0, 1],
      [1, 2],
      [2, 3],
      [2, 4],
      [2, 5],
      [2, 5],
    ]);
  });

  test("a component's own queued Action reads fresh facts", () => {
    const f = fixture();
    f.worker({ kind: "worker.take_after_raise", n: 7 });
    // The Output raised the limit before the queued Action ran.
    assert.deepEqual(f.seen(), [
      [0, 7],
      [1, 7],
    ]);
  });

  test("no facts are computed for a refused Action", () => {
    // `limits` throws on it.
    assert.deepEqual(fixture().worker({ kind: "worker.refused" }), disabled);
  });

  test("no facts are computed for an absent child", () => {
    const { store } = fixture();
    const spare = store.mountOrThrow(rootPath(app).child(spareSlot));
    // Its facts would throw.
    assert.deepEqual(store.dispatchTo(spare, { kind: "worker.panicking_facts" }), disabled);
  });

  test("a root guard runs before the facts", () => {
    const registry = new Registry<AppState, undefined>();
    registry.root(app);
    registry.admit(rootPath(app).child(workerSlot), (root) => root.limit > 0);
    const protocol = registry.freezeOrThrow();
    const { inbox } = eventBus(protocol, { workerCapacity: 4 });
    const store = Store.createOrThrow(protocol, { state: empty, services: undefined, inbox });
    const log = new TraceLog();
    store.addObserver(log);
    const workerMount = store.mountOrThrow(rootPath(app).child(workerSlot));
    assert.deepEqual(store.dispatchTo(workerMount, { kind: "worker.panicking_facts" }), disabled);
    assert.deepEqual(
      log.refusals.map((r) => r.by),
      ["root-guard"],
    );
    store.dispatchTo(store.mountOrThrow(rootPath(app)), { kind: "app.raise" });
    assert.deepEqual(store.dispatchTo(workerMount, take(4)), executed);
    assert.deepEqual(store.state.worker, [{ limit: 1, asked: 4 }]);
  });
});

/** What observers are told, in order. */
function told(store: ReturnType<typeof fixture>["store"]): string[] {
  const lines: string[] = [];
  store.addObserver({
    actionStart: (e) => void lines.push(`${e.meta.id} ${e.kind} starts`),
    inlineAction: (i) => void lines.push(`${i.within} ${i.kind} inline`),
    facts: (i) => void lines.push(`${i.at} ${i.path} ${Debug.debugValue(i.facts)}`),
    fault: (i) => void lines.push(`fault ${i.at} ${phaseDebug(i.phase)} ${i.message}`),
  });
  return lines;
}

describe("facts and observers", () => {
  test("observers are told the facts after the Action and before the reducer", () => {
    const f = fixture();
    const lines = told(f.store);
    f.worker(take(1));
    f.app({ kind: "app.raise_and_call", n: 2 });
    assert.deepEqual(lines, [
      "1 worker.take starts",
      "1 /worker { limit: 0, asked: 1 }",
      "2 app.raise_and_call starts",
      "2 worker.take inline",
      "2 /worker { limit: 1, asked: 2 }",
    ]);
  });

  test("a throw in the facts callback is that boundary's", () => {
    const throwing: Observer = {
      facts() {
        throw new Error("observer");
      },
    };
    const queued = fixture();
    queued.store.addObserver(throwing);
    const queuedLines = told(queued.store);
    assert.deepEqual(queued.worker(take(1)), faulted("observer"));
    assert.equal(queuedLines.at(-1), "fault 1 Observer(Start) observer");
    const inline = fixture();
    inline.store.addObserver(throwing);
    const inlineLines = told(inline.store);
    assert.deepEqual(inline.app({ kind: "app.raise_and_call", n: 1 }), faulted("observer"));
    assert.equal(inlineLines.at(-1), "fault 1 Observer(Inline) observer");
  });

  test("a bug report in a facts function is placed at the parent", () => {
    const f = fixture();
    const log = new BugLog();
    f.store.addObserver(log);
    f.worker({ kind: "worker.bad_facts" });
    f.app({ kind: "app.call_bad" }); // the same inline
    assert.deepEqual(
      log.reports.map(({ place }) => [place?.phase.kind, place?.path, place?.at]),
      [
        ["facts", "/", 1],
        ["facts", "/", 2],
      ],
    );
  });

  test("a throw in a facts function faults an execution observers saw start", () => {
    const f = fixture();
    const lines = told(f.store);
    assert.deepEqual(f.worker({ kind: "worker.panicking_facts" }), faulted("no facts"));
    assert.deepEqual(lines, ["1 worker.panicking_facts starts", "fault 1 Facts no facts"]);
    assert.deepEqual(f.seen(), [], "the reducer never ran");
  });

  test("a throw in an inline child's facts is its caller's", () => {
    const f = fixture();
    assert.deepEqual(f.app({ kind: "app.catch_panicking" }), executed);
    assert.ok(f.store.state.caught, "like any throw of an inline call");
    assert.deepEqual(f.seen(), []);
    const lines = told(f.store);
    assert.deepEqual(f.app({ kind: "app.call_panicking" }), faulted("no facts"));
    assert.equal(lines.at(-1), "fault 2 Reducer no facts");
  });
});

// ---------------------------------------------------------------------------
// Registration

function problems(root: AnyComponent) {
  const registry = new Registry<unknown, unknown>();
  registry.root(root);
  const r = registry.freeze();
  return r.ok ? [] : r.problems;
}

/** Reads facts and does not say so, as only untyped code can. */
const silent = component<WorkerState>()({
  name: "silent",
  actions: appAction,
  reduce(ctx) {
    ctx.set([(ctx as unknown as { readonly facts: Limits }).facts]);
  },
});

const silentSlot = child<AppState>()("silent", silent);

describe("facts and registration", () => {
  test("freeze reports a slot that binds no facts", () => {
    const forgetful = component<AppState>()({
      name: "forgetful",
      actions: appAction,
      reduce() {},
      register(r) {
        // @ts-expect-error: the worker reads facts
        r.child(workerSlot, { lens: field("worker"), service: (s) => s, onOutput() {} });
      },
    });
    const found = problems(forgetful);
    assert.deepEqual(found, [{ kind: "noFacts", path: "/worker" }]);
    assert.deepEqual(found.map(problemMessage), ["/worker reads facts but no slot binds them"]);
  });

  test("freeze reports facts bound for a component that does not declare them", () => {
    const host = component<AppState>()({
      name: "host",
      actions: appAction,
      reduce() {},
      register(r) {
        // @ts-expect-error: the component names no facts
        r.child(silentSlot, { lens: field("worker"), facts: () => ({ limit: 1, asked: 1 }) });
      },
    });
    const found = problems(host);
    assert.deepEqual(found, [{ kind: "undeclaredFacts", path: "/silent" }]);
    assert.deepEqual(found.map(problemMessage), [
      "/silent is given facts but does not declare that it reads them (`readsFacts`)",
    ]);
  });

  test("facts neither declared nor bound fault at the first read", () => {
    const host = component<AppState>()({
      name: "host",
      actions: appAction,
      reduce() {},
      register(r) {
        r.child(silentSlot, { lens: field("worker") });
      },
    });
    const { store } = Store.startOrThrow(host, { state: empty, services: undefined });
    const mount = store.mountOrThrow(rootPath(host).child(silentSlot));
    const result = store.dispatchTo(mount, { kind: "app.raise" });
    assert.ok(!result.ok && result.error.kind === "faulted");
    assert.match(result.error.message, /never supplied/);
  });

  test("freeze reports a root that reads facts", () => {
    assert.deepEqual(problems(worker as AnyComponent), [
      { kind: "rootHasOutputs" },
      { kind: "noFacts", path: "/" },
    ]);
  });

  test("a component that names facts must declare them, and only it", () => {
    component<WorkerState, undefined, Limits>()(
      // @ts-expect-error: it names facts and does not set `readsFacts`
      { name: "undeclared", actions: appAction, reduce() {} },
    );
    component<WorkerState>()(
      // @ts-expect-error: it sets `readsFacts` and names none
      { name: "unnamed", actions: appAction, readsFacts: true, reduce() {} },
    );
  });
});

// ---------------------------------------------------------------------------
// The harness

test("a harness supplies each reducer's facts", () => {
  const harness = new Harness();
  const facts = (limit: number): Limits => ({ limit, asked: 0 });
  harness.facts(worker, facts(8));
  let { state } = harness.reduce(worker, [], take(1));
  // A refusal runs no reducer: the facts wait for the next.
  harness.facts(worker, facts(9));
  assert.ok(!harness.dispatch(worker, state, { kind: "worker.refused" }).ok);
  const reduced = harness.dispatch(worker, state, take(1));
  assert.ok(reduced.ok);
  state = reduced.state;
  assert.deepEqual(state, [facts(8), facts(9)]);
  assert.throws(() => harness.reduce(worker, state, take(1)), /never supplied/);
});

test("a harness refuses to give one component's facts to another", () => {
  const counter = component<number, undefined, { readonly step: number }>()({
    name: "counter",
    actions: appAction,
    readsFacts: true,
    reduce(ctx) {
      ctx.update((n) => n + ctx.facts.step);
    },
  });
  const harness = new Harness();
  harness.facts(worker, { limit: 1, asked: 2 });
  assert.throws(
    () => harness.reduce(counter, 0, { kind: "app.raise" }),
    /facts are worker's, and the reducer counter's/,
  );
  // Nothing ran, and they still wait for their own component.
  assert.deepEqual(harness.reduce(worker, [], take(1)).state, [{ limit: 1, asked: 2 }]);
  harness.facts(counter, { step: 3 });
  assert.equal(harness.reduce(counter, 4, { kind: "app.raise" }).state, 7);
});

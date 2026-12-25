// `Port.toChild`: a lowerer or an Event adapter sends an Action straight to
// a child of the port's component. It takes its place in the queue, carries
// the Output's or Event's origin, and passes the child's checks as any
// queued Action does (the Rust port's tests/port_to_child.rs).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  child,
  component,
  field,
  ManualClock,
  message,
  never,
  optionalLens,
  type Port,
  rootPath,
  Store,
} from "../src/index.ts";
import { TraceLog } from "../src/observers/index.ts";

type KidAction =
  /** Emits its Action, an Output, then another Action. */
  | { readonly kind: "kid.tell"; readonly n: number }
  | { readonly kind: "kid.note"; readonly n: number };
type Told = { readonly kind: "kid.told"; readonly n: number };

const note = (n: number): KidAction => ({ kind: "kid.note", n });

const kid = component<readonly number[]>()({
  name: "kid",
  actions: message<KidAction>("kid.action"),
  outputs: message<Told>("kid.output"),
  isEnabled: (_, action) => !(action.kind === "kid.note" && action.n === 13),
  reduce(ctx, action) {
    if (action.kind === "kid.note") {
      ctx.update((s) => [...s, action.n]);
      return;
    }
    ctx.emitAction(note(100));
    ctx.emitOutput({ kind: "kid.told", n: action.n });
    ctx.emitAction(note(200));
  },
});

type Counted = { readonly kind: "app.counted"; readonly n: number };
type Heard = { readonly kind: "app.heard"; readonly n: number };
const counted = message<Counted>("app.action");
const heard = message<Heard>("app.heard");

/** Never mounted. */
const other = component<readonly number[]>()({ name: "other", actions: counted, reduce() {} });

interface AppState {
  readonly closed: boolean;
  readonly counted: readonly number[];
  readonly a: readonly number[];
  readonly b: readonly number[];
  /** Absent until created. */
  readonly c?: readonly number[];
}

const empty: AppState = { closed: false, counted: [], a: [], b: [] };

/** Counted, it calls `a` inline. */
const inline = 99;
const a = child<AppState>()("a", kid);
const b = child<AppState>()("b", kid);
const c = child<AppState>()("c", kid);
/** `c`'s name, for a component `c` does not hold. */
const mistyped = child<AppState>()("c", other);
/** Never bound. */
const lost = child<AppState>()("lost", kid);

/** The port of the adapter that ran last, kept past its return. */
let kept: Port<Counted, AppState> | undefined;

const app = component<AppState>()({
  name: "app",
  actions: counted,
  reduce(ctx, { n }) {
    ctx.update((s) => ({ ...s, counted: [...s.counted, n] }));
    // Its Output is lowered inside this call.
    if (n === inline) ctx.reduceChild(a, { kind: "kid.tell", n: 1 });
  },
  register(r) {
    // What `a` tells goes to its sibling, before and after the parent.
    r.child(a, {
      lens: field("a"),
      onOutput({ n }, port) {
        port.toChild(b, note(n));
        port.emitAction({ kind: "app.counted", n });
        port.toChild(b, note(n + 1));
      },
    });
    r.child(b, { lens: field("b"), guard: (s) => !s.closed, onOutput() {} });
    r.child(c, {
      lens: optionalLens(
        (s) => s.c,
        (s, c) => ({ ...s, c }),
      ),
      onOutput() {},
    });
    r.event(heard, ({ n }, port) => {
      kept = port;
      if (n === 0) port.toChild(lost, note(n));
      else if (n === 1) port.toChild(mistyped, { kind: "app.counted", n });
      else port.toChild(n === 2 ? c : b, note(n));
    });
  },
});

function fixture(state: AppState = empty) {
  const { store, sink } = Store.startOrThrow(app, {
    state,
    services: undefined,
    clock: new ManualClock(1_000),
  });
  const log = new TraceLog();
  store.addObserver(log);
  const mount = store.mountOrThrow(rootPath(app));
  const aMount = store.mountOrThrow(rootPath(app).child(a));
  return {
    store,
    log,
    mount,
    aMount,
    tell: (n: number) => store.dispatchOrThrow(aMount, { kind: "kid.tell", n }),
    hear(n: number) {
      assert.ok(sink.trySendTo(mount, heard, { kind: "app.heard", n }).ok);
      return store.drainEvents(8);
    },
  };
}

test("a lowered Action reaches a sibling in queue order", () => {
  const f = fixture();
  f.tell(7);
  assert.deepEqual(
    [f.store.state.a, f.store.state.b],
    [
      [100, 200],
      [7, 8],
    ],
  );
  assert.deepEqual(
    f.log.entries.map((e) => `${e.path} ${e.kind}`),
    ["/a kid.tell", "/a kid.note", "/b kid.note", "/ app.counted", "/b kid.note", "/a kid.note"],
  );
});

test("everything one Output lowers to shares its origin", () => {
  const f = fixture();
  f.tell(7);
  assert.deepEqual(
    f.log.entries.slice(2, 5).map((e) => e.origin),
    [0, 1, 2].map((loweringOrdinal) => ({
      causal: f.log.entries[0]?.id,
      component: f.aMount.instance, // the child that reported the Output
      emissionOrdinal: 1,
      loweringOrdinal,
    })),
  );
});

test("an adapter reaches a child", () => {
  const f = fixture();
  assert.deepEqual(f.hear(5), { ok: true, delivered: 1 });
  assert.deepEqual(f.store.state.b, [5]);
  assert.deepEqual(f.store.state.counted, [], "nothing forwarded it");
  const [event, noted] = f.log.entries;
  assert.deepEqual([noted?.path, noted?.causal], ["/b", event?.id]);
});

test("the child's checks still run", () => {
  const refusals = (f: ReturnType<typeof fixture>) =>
    f.log.refusals.map((r) => [r.path, r.by, r.sent.kind]);
  let f = fixture();
  f.hear(13);
  assert.deepEqual(refusals(f), [["/b", "component", "queued"]]);
  f = fixture({ ...empty, closed: true });
  f.hear(5);
  assert.deepEqual(refusals(f), [["/b", "guard", "queued"]]);
  assert.deepEqual(f.store.state.b, []);
});

test("an absent child refuses", () => {
  let f = fixture();
  f.hear(2);
  assert.deepEqual(
    f.log.refusals.map((r) => [r.path, r.by]),
    [["/c", "absent"]],
  );
  f = fixture({ ...empty, c: [] });
  f.hear(2);
  assert.deepEqual(f.store.state.c, [2]);
});

test("an inline child's Output is lowered to a sibling", () => {
  const f = fixture();
  f.store.dispatchOrThrow(f.mount, { kind: "app.counted", n: inline });
  assert.deepEqual(
    [f.store.state.a, f.store.state.b],
    [
      [100, 200],
      [1, 2],
    ],
  );
  assert.deepEqual(
    f.log.entries
      .filter((e) => e.path === "/b")
      .map((e) => [e.origin?.causal, e.origin?.loweringOrdinal]),
    [0, 2].map((lowering) => [f.log.entries[0]?.id, lowering]), // the caller's execution
  );
});

test("a slot of another type, or an unbound one, faults the Store as a reducer's does", () => {
  const fault = (n: number) => {
    const r = fixture().hear(n);
    return !r.ok && r.error.kind === "faulted" ? r.error.message : undefined;
  };
  assert.equal(fault(1), "causet: slot c holds another type");
  assert.equal(fault(0), "causet: slot lost is not bound under /");
});

test("a port used after its adapter returned throws", () => {
  fixture().hear(5);
  assert.throws(() => kept?.toChild(b, note(1)), /port used after/);
});

test("only the parent's own slots fit its port", () => {
  const elsewhere = child<{ readonly x: number }>()("b", kid);
  component<AppState>()({
    name: "host",
    actions: counted,
    outputs: never,
    reduce() {},
    register(r) {
      r.event(heard, ({ n }, port) => {
        // @ts-expect-error: a slot of another parent
        port.toChild(elsewhere, note(n));
      });
    },
  });
});

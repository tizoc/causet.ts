// Root guards: the application's checks on a mount below the root, reading
// the whole State. They check every Action that enters the mount and the
// root's own inline calls, never an inline call made below the root, and
// run after availability and before the slot guard and the component's own
// check (the Rust port's tests/root_guards.rs).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  child,
  type DispatchOutcome,
  ManualClock,
  Registry,
  rootPath,
  Store,
} from "../src/index.ts";
import { BugLog, type RefusedBy, TraceLog } from "../src/observers/index.ts";
import {
  type AppAction,
  type AppServices,
  type AppState,
  app,
  appServices,
  bumped,
  emptyApp,
  type LeafAction,
  leaf,
  leafSlot,
  type MidAction,
  type MidState,
  mayAdd,
  mid,
  midLeaf,
  midMayForward,
  midPath,
  midSlot,
  otherLeaf,
  otherMayAdd,
  otherSlot,
  spareNever,
  sparePath,
  tip,
} from "./support/guarded.ts";

function fixture(state: AppState) {
  const registry = new Registry<AppState, AppServices>();
  registry.root(app);
  registry.admit(midPath(), midMayForward);
  registry.admit(midLeaf(), mayAdd);
  registry.admit(otherLeaf(), otherMayAdd);
  registry.admit(sparePath(), spareNever);
  const protocol = registry.freezeOrThrow();
  const { sink, inbox } = eventBus(protocol, { workerCapacity: 16 });
  const store = Store.createOrThrow(protocol, {
    state,
    services: appServices,
    inbox,
    clock: new ManualClock(1_000),
  });
  const log = new TraceLog();
  store.addObserver(log);
  return {
    store,
    sink,
    log,
    app: protocol.resolveOrThrow(rootPath(app)),
    mid: protocol.resolveOrThrow(midPath()),
    other: protocol.resolveOrThrow(rootPath(app).child(otherSlot)),
    leaf: protocol.resolveOrThrow(midLeaf()),
    otherLeaf: protocol.resolveOrThrow(otherLeaf()),
  };
}

type Fixture = ReturnType<typeof fixture>;

function blocking(blocked: readonly number[]): AppState {
  return { ...emptyApp, blocked, limit: 1_000 };
}

function outcome(r: ReturnType<Fixture["store"]["dispatchTo"]>): DispatchOutcome {
  assert.ok(r.ok, "the dispatch ran");
  return r.outcome;
}

const toLeaf = (f: Fixture, action: LeafAction): DispatchOutcome =>
  outcome(f.store.dispatchTo(f.leaf, action));

const toMid = (f: Fixture, action: MidAction): DispatchOutcome =>
  outcome(f.store.dispatchTo(f.mid, action));

const toOther = (f: Fixture, action: MidAction): DispatchOutcome =>
  outcome(f.store.dispatchTo(f.other, action));

function bump(f: Fixture, n: number): void {
  assert.ok(f.sink.trySendTo(f.leaf, bumped, { kind: "leaf.bumped", n }).ok);
}

function drain(f: Fixture): void {
  assert.ok(f.store.drainEvents(16).ok);
}

const total = (f: Fixture): number => f.store.state.mid.leaf?.total ?? 0;
const otherTotal = (f: Fixture): number => f.store.state.other.leaf?.total ?? 0;

type Sent = "root" | "queued" | "effect" | "inline";

/** Every refusal so far: its path, kind, what refused it and where it was sent from. */
const refusals = (f: Fixture): [string, string, RefusedBy, Sent][] =>
  f.log.refusals.map((r) => [r.path, r.kind, r.by, r.sent.kind]);

const rootGuard = (path: string, sent: Sent): [string, string, RefusedBy, Sent] => [
  path,
  "leaf.add",
  "root-guard",
  sent,
];

const add = (n: number): LeafAction => ({ kind: "leaf.add", n });

/** Each route by which an Action enters the leaf, with `n`. */
function everyRoute(f: Fixture, n: number): void {
  toLeaf(f, add(n)); // from outside
  toLeaf(f, { kind: "leaf.again", n }); // queued by itself
  toMid(f, { kind: "mid.send", action: add(n) }); // queued by its parent
  bump(f, n); // adapted from an Event
  drain(f);
  toLeaf(f, { kind: "leaf.ask", n }); // lowered from its child's Output
  toLeaf(f, { kind: "leaf.echo", n }); // dispatched by its Effect handler
}

describe("root guards", () => {
  test("a root guard checks every Action that enters its mount", () => {
    const f = fixture(blocking([5]));
    everyRoute(f, 5);
    assert.equal(total(f), 0, "nothing blocked was added");
    assert.deepEqual(
      refusals(f),
      (["root", "queued", "queued", "queued", "queued", "effect"] as const).map((sent) =>
        rootGuard("/mid/leaf", sent),
      ),
    );

    everyRoute(f, 1);
    assert.equal(total(f), 6, "every route admits what the guard allows");
    assert.equal(refusals(f).length, 6);
  });

  test("a root guard reads the State when the Action runs", () => {
    // Blocked after the Event was sent, before its Action ran: refused.
    let f = fixture(blocking([]));
    bump(f, 5);
    outcome(f.store.dispatchTo(f.app, { kind: "app.block", n: 5 }));
    drain(f);
    assert.equal(total(f), 0);
    assert.deepEqual(refusals(f), [rootGuard("/mid/leaf", "queued")]);

    // Unblocked in between: admitted.
    f = fixture(blocking([5]));
    bump(f, 5);
    outcome(f.store.dispatchTo(f.app, { kind: "app.unblock", n: 5 }));
    drain(f);
    assert.equal(total(f), 5);
    assert.deepEqual(refusals(f), []);

    // The leaf's own State, as it stands: the limit counts what was added.
    f = fixture({ ...blocking([]), limit: 10 });
    assert.equal(toLeaf(f, add(6)), "executed");
    assert.equal(toLeaf(f, add(6)), "disabled");
    assert.equal(toLeaf(f, add(4)), "executed");
    assert.equal(total(f), 10);
  });

  test("two mounts of one component have their own root guards", () => {
    const f = fixture({ ...blocking([5]), otherBlocked: [7] });
    for (const n of [5, 7]) {
      outcome(f.store.dispatchTo(f.leaf, add(n)));
      outcome(f.store.dispatchTo(f.otherLeaf, add(n)));
    }
    assert.deepEqual([total(f), otherTotal(f)], [7, 5]);
    assert.deepEqual(refusals(f), [
      rootGuard("/mid/leaf", "root"),
      rootGuard("/other/leaf", "root"),
    ]);
  });

  test("an inline call below the root does not run the root guard, and says so", () => {
    const f = fixture({ ...blocking([]), otherBlocked: [7] });
    const forward = (n: number) => toOther(f, { kind: "mid.forward", action: add(n) });
    // /other has no root guard for what it forwards: the call is the
    // caller's, and the leaf's root guard does not run.
    forward(7);
    assert.equal(otherTotal(f), 7);
    const inline = f.log.inline[0];
    assert.ok(inline);
    assert.deepEqual([inline.path, inline.rootGuardSkipped], ["/other/leaf", true]);
    // The slot guard and the leaf's own check still run inline.
    forward(13);
    forward(100);
    assert.equal(otherTotal(f), 7);
    const inlineRefusal = (by: RefusedBy) => ["/other/leaf", "leaf.add", by, "inline"];
    assert.deepEqual(refusals(f), [inlineRefusal("guard"), inlineRefusal("component")]);
    assert.deepEqual(f.store.state.other.outcomes, ["reduced", "refused", "refused"]);
  });

  test("an inline call from the root runs the root guard", () => {
    const f = fixture(blocking([5]));
    const call = (n: number) =>
      outcome(
        f.store.dispatchTo(f.app, {
          kind: "app.mid",
          action: { kind: "mid.forward", action: add(n) },
        }),
      );
    // The root holds the whole State, so its inline call into /mid is
    // checked by the root guard there.
    call(5);
    assert.deepEqual(refusals(f), [["/mid", "mid.forward", "root-guard", "inline"]]);
    call(2);
    assert.equal(total(f), 2);
    // Told as run (/mid) and as skipped by /mid's own inline call (/mid/leaf).
    assert.deepEqual(
      f.log.inline.map((i) => [i.path, i.rootGuardSkipped]),
      [
        ["/mid", false],
        ["/mid/leaf", true],
      ],
    );
  });

  test("the root guard on the root's inline call reads its changes so far", () => {
    // The root blocks 4 and then calls /mid inline: the root guard there
    // reads the State the root's reducer has made, not the one it began with.
    const f = fixture(blocking([]));
    outcome(f.store.dispatchTo(f.app, { kind: "app.block_then_forward", n: 4 }));
    assert.equal(total(f), 0);
    assert.deepEqual(refusals(f), [["/mid", "mid.forward", "root-guard", "inline"]]);
  });

  test("the root's inline call checks in the queued order", () => {
    // 131 is blocked (the root guard) and ends in 31 (App's slot guard on
    // /mid); 1031 ends in 31 and is 1000 or more (Mid's own check); 1000 is
    // only the latter. /spare is absent, and its root guard refuses all.
    const f = fixture(blocking([131]));
    const forward = (n: number): MidAction => ({ kind: "mid.forward", action: add(n) });
    const calls: AppAction[] = [
      { kind: "app.mid", action: forward(131) },
      { kind: "app.mid", action: forward(1031) },
      { kind: "app.mid", action: forward(1000) },
      { kind: "app.spare", action: forward(5) },
    ];
    for (const call of calls) outcome(f.store.dispatchTo(f.app, call));
    const inline = (path: string, by: RefusedBy) => [path, "mid.forward", by, "inline"];
    assert.deepEqual(refusals(f), [
      inline("/mid", "root-guard"),
      inline("/mid", "guard"),
      inline("/mid", "component"),
      inline("/spare", "absent"),
    ]);
  });

  test("a root guard's bug report is placed at the root", () => {
    const f = fixture(blocking([]));
    const bugs = new BugLog();
    f.store.addObserver(bugs);
    assert.equal(toLeaf(f, add(777)), "disabled");
    const place = bugs.reports[0]?.place;
    assert.ok(place);
    assert.deepEqual([place.phase, place.path], [{ kind: "admission" }, "/"]);
  });

  test("a forwarded Action is checked where it entered", () => {
    // The root guard on /mid checks the wrapper, on every route into /mid,
    // so the addition never reaches the leaf.
    const f = fixture(blocking([5]));
    assert.equal(toMid(f, { kind: "mid.forward", action: add(5) }), "disabled");
    assert.equal(total(f), 0);
    assert.deepEqual(refusals(f), [["/mid", "mid.forward", "root-guard", "root"]]);
    assert.equal(toMid(f, { kind: "mid.forward", action: add(6) }), "executed");
    assert.equal(total(f), 6);
  });

  test("the checks run in order, and the first refusal is told", () => {
    const refused = (f: Fixture, action: LeafAction): RefusedBy | undefined => {
      const before = f.log.refusals.length;
      assert.equal(toLeaf(f, action), "disabled");
      return f.log.refusals[before]?.by;
    };
    // 113 ends in 13 (the slot guard) and is 100 or more (the leaf's own
    // check); 150 is too; 13 is blocked by the root guard as well.
    const f = fixture(blocking([13, 150]));
    assert.equal(refused(f, add(113)), "guard");
    assert.equal(refused(f, add(150)), "root-guard");
    assert.equal(refused(f, add(13)), "root-guard");

    // With the leaf gone, every check would refuse 13; availability comes
    // first, on the queued path and inline.
    toMid(f, { kind: "mid.drop_leaf" });
    assert.equal(refused(f, add(13)), "absent");
    const before = f.log.refusals.length;
    toMid(f, { kind: "mid.send", action: add(113) });
    toOther(f, { kind: "mid.drop_leaf" });
    toOther(f, { kind: "mid.forward", action: add(113) });
    const after = f.log.refusals.slice(before).map((r) => [r.by, r.sent.kind]);
    assert.deepEqual(after, [
      ["absent", "queued"],
      ["absent", "inline"],
    ]);
  });

  test("a throwing root guard faults the Store", () => {
    const f = fixture(blocking([]));
    const result = f.store.dispatchTo(f.leaf, add(666));
    assert.ok(!result.ok && result.error.kind === "faulted", JSON.stringify(result));
    assert.match(result.error.message, /a root guard that panics/);
  });

  test("freeze reports misplaced root guards", () => {
    const nowhere = child<MidState>()("nowhere", leaf);
    const notATip = child<MidState>()("leaf", tip);
    const registry = new Registry<AppState, AppServices>();
    registry.root(app);
    registry.admit(rootPath(app).child(midSlot).child(nowhere), () => false);
    registry.admit(rootPath(mid).child(leafSlot), () => false);
    registry.admit(rootPath(app).child(midSlot).child(notATip), () => false);
    registry.admit(rootPath(app), () => false);
    // A child of the root is fine.
    registry.admit(midPath(), () => false);
    registry.admit(midLeaf(), () => false);
    registry.admit(midLeaf(), () => false);
    const r = registry.freeze();
    assert.ok(!r.ok, "the registration is refused");
    assert.deepEqual(r.problems, [
      { kind: "rootGuardNoMount", path: "/mid/nowhere" },
      { kind: "rootGuardOtherComponent", path: "/" },
      { kind: "rootGuardOtherComponent", path: "/mid/leaf" },
      { kind: "rootGuardOnRoot" },
      { kind: "rootGuardTwice", path: "/mid/leaf" },
    ]);
  });
});

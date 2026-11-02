// As the other ports' faults tests check it: a throw in the work an Effect's
// `dispatch` runs faults the Store as it leaves that work, whether or not
// the handler catches it: the fault is the throw's, the bus closes, and
// nothing else in the root input runs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  component,
  type DispatchOutcome,
  ManualClock,
  message,
  Registry,
  rootPath,
  Store,
} from "../src/index.ts";
import { phaseDebug } from "../src/observe.ts";
import { TraceLog } from "../src/observers/index.ts";

// What the Effect `run` does once it has dispatched `note 1`: catch a
// dispatch's throw and carry on; dispatch `nested`, whose Effect catches the
// throw, and catch what comes out of its own dispatch; or catch the throw,
// then throw its own.
type Then = "catch" | "catchNested" | "catchThenThrow";

type CatcherAction =
  | { readonly kind: "catcher.start"; readonly next: Then }
  | { readonly kind: "catcher.nested" }
  | { readonly kind: "catcher.note"; readonly n: number }
  | { readonly kind: "catcher.boom" };
type CatcherEffect =
  | { readonly kind: "catcher.run"; readonly next: Then }
  | { readonly kind: "catcher.after" };
type Ping = { readonly kind: "catcher.ping" };

const pings = message<Ping>("catcher.ping");

// What the handlers saw.
interface Seen {
  caught: string[];
  afterCatch: DispatchOutcome[];
  replyClosed: boolean | undefined;
  afterRan: boolean;
}

const catcher = component<readonly number[], Seen>()({
  name: "catcher",
  actions: message<CatcherAction>("catcher.action"),
  effects: message<CatcherEffect>("catcher.effect"),
  reduce(ctx, action) {
    switch (action.kind) {
      case "catcher.start":
        ctx.emitEffect({ kind: "catcher.run", next: action.next });
        ctx.emitAction({ kind: "catcher.note", n: 99 });
        ctx.emitEffect({ kind: "catcher.after" });
        break;
      case "catcher.nested":
        ctx.emitEffect({ kind: "catcher.run", next: "catch" });
        break;
      case "catcher.note":
        ctx.update((notes) => [...notes, action.n]);
        break;
      case "catcher.boom":
        throw new Error("boom");
    }
  },
  handle(ctx, effect) {
    if (effect.kind === "catcher.after") {
      ctx.service.afterRan = true;
      return;
    }
    if (ctx.dispatch({ kind: "catcher.note", n: 1 }) !== "executed") {
      throw new Error("note 1 refused");
    }
    const inner: CatcherAction =
      effect.next === "catchNested" ? { kind: "catcher.nested" } : { kind: "catcher.boom" };
    let caught: string;
    try {
      caught = ctx.dispatch(inner);
    } catch (e) {
      caught = e instanceof Error && e.message === "boom" ? "boom" : "another error";
    }
    const after = ctx.dispatch({ kind: "catcher.note", n: 2 });
    const reply = ctx.reply(pings).trySend({ kind: "catcher.ping" });
    const seen = ctx.service;
    seen.caught.push(caught);
    seen.afterCatch.push(after);
    seen.replyClosed = !reply.ok && reply.error.kind === "closed";
    if (effect.next === "catchThenThrow") throw new Error("the handler's own throw");
  },
  register(r) {
    r.event(pings, (_, port) => port.emitAction({ kind: "catcher.start", next: "catch" }));
  },
});

function fixture() {
  const registry = new Registry<readonly number[], Seen>();
  registry.root(catcher);
  const proto = registry.freezeOrThrow();
  const { sink, inbox } = eventBus(proto, { workerCapacity: 16, session: 1 });
  const store = Store.createOrThrow(proto, {
    state: [],
    services: { caught: [], afterCatch: [], replyClosed: undefined, afterRan: false },
    inbox,
    clock: new ManualClock(1_000),
  });
  const log = new TraceLog();
  const faults: string[] = [];
  store.addObserver(log);
  store.addObserver({
    fault: (f) => faults.push(`${phaseDebug(f.phase)} at ${f.at}: ${f.message}`),
  });
  return { store, sink, mount: proto.resolveOrThrow(rootPath(catcher)), log, faults };
}

type Fixture = ReturnType<typeof fixture>;

// Every execution started, as "kind depth".
function started(f: Fixture): string[] {
  return f.log.entries.map((e) => `${e.kind} ${e.depth}`);
}

// The fault, as the observer is told of it: at the Action that threw.
function boomFault(f: Fixture): string[] {
  const boom = f.log.entries.find((e) => e.kind === "catcher.boom");
  return [`Reducer at ${boom?.id}: boom`];
}

const faulted = { ok: false, error: { kind: "faulted", message: "boom" } };

test("a throw a handler catches from its dispatch faults the Store", () => {
  const f = fixture();
  const result = f.store.dispatchTo(f.mount, { kind: "catcher.start", next: "catch" });
  // The root input returns the fault: the throw's message, at its place.
  assert.deepEqual(result, faulted);
  assert.equal(f.store.fault, "boom");
  assert.match(f.store.faultLocation ?? "", /faults\.test\.ts:\d+$/);
  assert.deepEqual(f.faults, boomFault(f), "observers are told once");
  // The handler caught the throw, then found the Store faulted: its
  // dispatch ran nothing and its reply found the bus closed.
  const seen = f.store.services;
  assert.deepEqual(seen.caught, ["boom"]);
  assert.deepEqual(seen.afterCatch, ["faulted"]);
  assert.equal(seen.replyClosed, true);
  // Nothing ran after the throw: not the handler's dispatch, nor what was
  // queued after its Effect. What ran before has its own depth.
  assert.deepEqual(f.store.state, [1]);
  assert.equal(seen.afterRan, false);
  assert.deepEqual(started(f), [
    "catcher.start 1",
    "catcher.run 2",
    "catcher.note 3",
    "catcher.boom 3",
  ]);
  // Later calls are refused as faulted, and the bus is closed.
  assert.deepEqual(f.store.dispatchTo(f.mount, { kind: "catcher.note", n: 3 }), faulted);
  assert.deepEqual(f.store.drainEvents(16), faulted);
  const sent = f.sink.trySendTo(f.mount, pings, { kind: "catcher.ping" });
  assert.equal(!sent.ok && sent.error.kind, "closed");
  assert.equal(f.faults.length, 1);
});

test("every level that catches it finds the Store faulted", () => {
  const f = fixture();
  const result = f.store.dispatchTo(f.mount, { kind: "catcher.start", next: "catchNested" });
  assert.deepEqual(result, faulted);
  assert.deepEqual(f.faults, boomFault(f));
  // The inner handler caught the throw; the outer one caught what ended the
  // rest of the inner root input's work, not the throw again.
  const seen = f.store.services;
  assert.deepEqual(seen.caught, ["boom", "another error"]);
  assert.deepEqual(seen.afterCatch, ["faulted", "faulted"]);
  assert.deepEqual(f.store.state, [1, 1]);
  assert.deepEqual(started(f), [
    "catcher.start 1",
    "catcher.run 2",
    "catcher.note 3",
    "catcher.nested 3",
    "catcher.run 4",
    "catcher.note 5",
    "catcher.boom 5",
  ]);
});

test("the first throw is the fault", () => {
  const f = fixture();
  const result = f.store.dispatchTo(f.mount, { kind: "catcher.start", next: "catchThenThrow" });
  assert.deepEqual(result, faulted);
  assert.deepEqual(f.faults, boomFault(f));
});

test("an Event's root input returns the fault too", () => {
  const f = fixture();
  f.sink.trySendTo(f.mount, pings, { kind: "catcher.ping" });
  f.sink.trySendTo(f.mount, pings, { kind: "catcher.ping" });
  assert.deepEqual(f.store.drainEvents(16), faulted);
  // The second Event never ran.
  assert.deepEqual(f.store.state, [1]);
  assert.deepEqual(started(f), [
    "catcher.ping 1",
    "catcher.start 2",
    "catcher.run 3",
    "catcher.note 4",
    "catcher.boom 4",
  ]);
  assert.equal(f.faults.length, 1);
});

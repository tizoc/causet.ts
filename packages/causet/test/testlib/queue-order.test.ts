// Queue order (the Rust port's causet-test tests/queue_order.rs, as the
// OCaml port has it): the harness keeps production's queue order and the
// timer's lane and lifecycle. The default scenario delivers held Events in
// the order the lanes would run them, a simulated timer sends into the
// worker lane like the real one, and a stopped timer fires nothing. A
// simulated Service that stands in for a worker sends as one too.
//
// The other ports tell the lanes apart by thread: a send from the Store's
// thread takes the Store lane. Here a send made while the Store runs a root
// input takes it, so the tests make their Store-lane sends from an Effect
// handler (the probe's `send` Action), and their worker sends from outside
// any run, where the other ports spawn a thread.

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus, type HeldEvent, heldBus, type Lane } from "../../src/hosting/index.ts";
import {
  component,
  type Mount,
  message,
  Registry,
  RequestId,
  rootPath,
  type SendResult,
  type Sink,
  Store,
  Timer,
  timerFired,
} from "../../src/index.ts";
import { Node, nextInQueueOrder, noWorld, Scenario, type World } from "../../src/test/index.ts";

/** How a send is made from inside the Store's run. */
type How = "back" | "front" | "worker";

type Input =
  | { readonly kind: "edge.action.prime" }
  | { readonly kind: "edge.action.note"; readonly note: string }
  /** Its handler sends each note, in order, as `how` says. */
  | { readonly kind: "edge.action.send"; readonly sends: ReadonlyArray<readonly [string, How]> };

type Send = {
  readonly kind: "edge.effect.send";
  readonly sends: ReadonlyArray<readonly [string, How]>;
};

type Seen = { readonly kind: "edge.seen"; readonly note: string };

const seen = message<Seen>("edge.seen");

// What each send made from the handler did, in order.
const outcomes: string[] = [];

const outcome = (r: SendResult<Seen>): string => (r.ok ? "sent" : r.error.kind);

const probe = component<readonly string[]>()({
  name: "probe",
  actions: message<Input>("edge.action"),
  effects: message<Send>("edge.effect"),
  reduce(ctx, input) {
    switch (input.kind) {
      case "edge.action.note":
        ctx.update((s) => [...s, input.note]);
        break;
      case "edge.action.send":
        ctx.emitEffect({ kind: "edge.effect.send", sends: input.sends });
        break;
      case "edge.action.prime":
        break;
    }
  },
  handle(ctx, effect) {
    const reply = ctx.reply(seen);
    for (const [note, how] of effect.sends) {
      const ev: Seen = { kind: "edge.seen", note };
      outcomes.push(
        outcome(
          how === "back"
            ? reply.trySend(ev)
            : how === "front"
              ? reply.sendFront(ev)
              : reply.trySendAsWorker(ev),
        ),
      );
    }
  },
  register(r) {
    r.event(seen, (ev, port) => port.emitAction({ kind: "edge.action.note", note: ev.note }));
    r.event(timerFired, (_, port) => port.emitAction({ kind: "edge.action.note", note: "timer" }));
  },
});

type Probe = typeof probe;

const lanes = (held: readonly HeldEvent[]): Lane[] => held.map((e) => e.lane);

function ok<Ev>(r: SendResult<Ev>): void {
  assert.ok(r.ok, "the send was refused");
}

function node(scenario: Scenario): {
  node: Node<readonly string[], undefined>;
  mount: Mount<Probe>;
} {
  const n = Node.create("probe", probe, {
    state: [],
    services: undefined,
    session: 1,
    clock: scenario.clock,
  });
  const mount = n.mount(rootPath(probe));
  n.dispatch(mount, { kind: "edge.action.prime" });
  return { node: n, mount };
}

function productionStore(workerCapacity: number) {
  const registry = new Registry<readonly string[], undefined>();
  registry.root(probe);
  const proto = registry.freezeOrThrow();
  const mount = proto.resolveOrThrow(rootPath(probe));
  const { sink, inbox } = eventBus(proto, { workerCapacity });
  const store = Store.createOrThrow(proto, { state: [], services: undefined, inbox });
  store.dispatchOrThrow(mount, { kind: "edge.action.prime" });
  return { store, sink, mount };
}

// A send from outside any run: a worker's.
function fromWorker(sink: Sink, mount: Mount<Probe>, note: string): void {
  ok(sink.trySendTo(mount, seen, { kind: "edge.seen", note }));
}

// A front send from outside any run, through a reply route as a Service holds one.
function frontFromWorker(sink: Sink, mount: Mount<Probe>, note: string): void {
  const reply = sink.replyFor(mount, seen, 1);
  assert.ok(reply);
  ok(reply.sendFront({ kind: "edge.seen", note }));
}

// Sends from inside the Store's run, made by a root input: through the
// Store for production, through the node for the test.
type Dispatch = (sends: ReadonlyArray<readonly [string, How]>) => void;

const stepAll = (scenario: Scenario, nodes: readonly Node<readonly string[], undefined>[]) => {
  while (scenario.step(nodes, noWorld) !== undefined) {
    // Until nothing is held or ahead.
  }
};

test("the default scenario keeps the Store lane's priority", () => {
  // First establish the production order for exactly this backlog.
  const production = productionStore(8);
  fromWorker(production.sink, production.mount, "worker");
  production.store.dispatchOrThrow(production.mount, {
    kind: "edge.action.send",
    sends: [["store", "back"]],
  });
  production.store.drainEvents(8);
  assert.deepEqual(production.store.state, ["store", "worker"]);

  const scenario = new Scenario(1, 1_000);
  const { node: n, mount } = node(scenario);
  fromWorker(n.sink, mount, "worker");
  n.dispatch(mount, { kind: "edge.action.send", sends: [["store", "back"]] });
  assert.deepEqual(lanes(n.held()), ["worker", "store"]);
  assert.ok(scenario.step([n], noWorld));
  assert.ok(scenario.step([n], noWorld));
  assert.deepEqual(n.state, production.store.state);
});

test("the default scenario keeps the order of sends to the head", () => {
  const scenario = new Scenario(1, 1_000);
  const { node: n, mount } = node(scenario);
  n.dispatch(mount, { kind: "edge.action.send", sends: [["first", "front"]] });
  n.dispatch(mount, { kind: "edge.action.send", sends: [["second", "front"]] });
  assert.ok(scenario.step([n], noWorld));
  assert.ok(scenario.step([n], noWorld));
  assert.deepEqual(n.state, ["second", "first"]);
});

const request = (n: Node<readonly string[], undefined>): RequestId =>
  new RequestId(n.session, 1, 0);

// Rust drops the Timer; this one is stopped, which drops its pending timers.
test("a stopped simulated timer drops its pending alarms", () => {
  const scenario = new Scenario(1, 1_000);
  const { node: n, mount } = node(scenario);
  const reply = n.sink.replyFor(mount, timerFired, 1);
  assert.ok(reply);
  const { timer, control } = Timer.simulated(scenario.clock);
  timer.after(1, reply, request(n));
  timer.stop();
  scenario.clock.advance(1);
  assert.equal(control.fireDue(), 0, "a stopped Timer must never send another alarm");
  assert.equal(n.held().length, 0);
});

test("a simulated timer uses the worker lane, as the real timer does", () => {
  const scenario = new Scenario(1, 1_000);
  const { node: n, mount } = node(scenario);
  const reply = n.sink.replyFor(mount, timerFired, 1);
  assert.ok(reply);
  const { timer, control } = Timer.simulated(scenario.clock);
  timer.after(0, reply, request(n));
  assert.equal(control.fireDue(), 1);
  assert.deepEqual(lanes(n.held()), ["worker"]);
});

test("a mixed backlog runs in production order", () => {
  const backlog = (sink: Sink, mount: Mount<Probe>, dispatch: Dispatch): void => {
    fromWorker(sink, mount, "w1");
    dispatch([
      ["b1", "back"],
      ["f1", "front"],
      ["b2", "back"],
      ["f2", "front"],
    ]);
    fromWorker(sink, mount, "w2");
  };
  const production = productionStore(8);
  backlog(production.sink, production.mount, (sends) =>
    production.store.dispatchOrThrow(production.mount, { kind: "edge.action.send", sends }),
  );
  production.store.drainEvents(16);
  assert.deepEqual(production.store.state, ["f2", "f1", "b1", "b2", "w1", "w2"]);

  const scenario = new Scenario(1, 1_000);
  const { node: n, mount } = node(scenario);
  backlog(n.sink, mount, (sends) => n.dispatch(mount, { kind: "edge.action.send", sends }));
  stepAll(scenario, [n]);
  assert.deepEqual(n.state, production.store.state);
});

// A front send from a worker is held as one to the head of the worker
// lane, and the default scenario runs it where production would: after the
// Store lane, ahead of the rest of the worker lane.
test("a front send from a worker runs in production order", () => {
  const backlog = (sink: Sink, mount: Mount<Probe>, dispatch: Dispatch): void => {
    fromWorker(sink, mount, "w1");
    frontFromWorker(sink, mount, "wf1");
    frontFromWorker(sink, mount, "wf2");
    fromWorker(sink, mount, "w2");
    dispatch([
      ["b1", "back"],
      ["f1", "front"],
    ]);
  };
  const production = productionStore(8);
  backlog(production.sink, production.mount, (sends) =>
    production.store.dispatchOrThrow(production.mount, { kind: "edge.action.send", sends }),
  );
  production.store.drainEvents(16);
  assert.deepEqual(production.store.state, ["f1", "b1", "wf2", "wf1", "w1", "w2"]);

  const scenario = new Scenario(1, 1_000);
  const { node: n, mount } = node(scenario);
  backlog(n.sink, mount, (sends) => n.dispatch(mount, { kind: "edge.action.send", sends }));
  const held = n.held();
  assert.deepEqual(lanes(held), ["worker", "worker", "worker", "worker", "store", "store"]);
  assert.deepEqual(
    held.map((e) => e.front),
    [false, true, true, false, false, true],
  );
  assert.equal(nextInQueueOrder(held), 5, "the Store lane's front first");
  assert.equal(
    nextInQueueOrder(held.filter((e) => e.lane === "worker")),
    2,
    "then the worker lane's newest front",
  );
  stepAll(scenario, [n]);
  assert.deepEqual(n.state, production.store.state);
});

test("a released worker front send goes to the head of the worker lane", () => {
  const registry = new Registry<readonly string[], undefined>();
  registry.root(probe);
  const proto = registry.freezeOrThrow();
  const mount = proto.resolveOrThrow(rootPath(probe));
  const { sink, inbox, held } = heldBus(proto, { workerCapacity: 2, session: 1 });
  const store = Store.createOrThrow(proto, { state: [], services: undefined, inbox });
  store.dispatchOrThrow(mount, { kind: "edge.action.prime" });
  fromWorker(sink, mount, "back");
  frontFromWorker(sink, mount, "front");
  frontFromWorker(sink, mount, "over");
  const ids = held.list().map((e) => e.id);
  assert.deepEqual(held.release(ids[0] as number), { ok: true });
  assert.deepEqual(held.release(ids[1] as number), { ok: true });
  // Released at the head, still bounded by the worker lane's capacity.
  assert.deepEqual(held.release(ids[2] as number), { ok: false, error: "full" });
  store.drainEvents(16);
  assert.deepEqual(store.state, ["front", "back"]);
});

test("a simulated worker keeps the worker lane", () => {
  const scenario = new Scenario(1, 1_000);
  const { node: n, mount } = node(scenario);
  const sink = n.sink;
  // Stands in for a worker: sends once the clock reaches `at`.
  let at: number | undefined = 1_001;
  const world: World = {
    nextTime: () => at,
    advance(now) {
      if (at === undefined || at > now) return;
      at = undefined;
      ok(sink.trySendToAsWorker(mount, seen, { kind: "edge.seen", note: "external worker" }));
      const reply = sink.replyFor(mount, seen, 1);
      assert.ok(reply);
      ok(reply.trySendAsWorker({ kind: "edge.seen", note: "worker reply" }));
    },
  };
  assert.ok(scenario.step([n], world));
  assert.deepEqual(lanes(n.held()), ["worker", "worker"]);
  // A send made while the Store runs takes the Store lane.
  n.dispatch(mount, { kind: "edge.action.send", sends: [["store", "back"]] });
  assert.equal(n.held()[2]?.lane, "store");
});

test("a worker send made while the Store runs is refused when the lane is full", () => {
  const { store, mount } = productionStore(1);
  outcomes.length = 0;
  store.dispatchOrThrow(mount, {
    kind: "edge.action.send",
    sends: [
      ["w1", "worker"],
      ["w2", "worker"],
      // The Store lane is not bounded.
      ["store", "back"],
    ],
  });
  assert.deepEqual(outcomes, ["sent", "full", "sent"]);
  store.drainEvents(8);
  assert.deepEqual(store.state, ["store", "w1"]);
});

// An acceptance scenario (the Rust port's causet-test tests/acceptance.rs, as
// the OCaml port has it): two Stores on a simulated network, a reply delayed
// past its timeout, a restart that refuses the old route and leaves an old
// request to the application's recovery policy, and the same outcome from
// the same seed. Then a focused transition test from a validated fixture, a
// composite on the real Store, and generated runs of the two Stores with
// planted failures for shrinking to find, at the seeds and with the choices
// the Rust port finds them.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  approveUpTo,
  type Charged,
  cartSlot,
  charged,
  empty,
  protocol,
  type ShopState,
  shopRoot,
} from "../../src/guide/shop.ts";
import type { HeldEvent } from "../../src/hosting/index.ts";
import {
  component,
  type ExecutionId,
  ManualClock,
  type Mount,
  message,
  Pending,
  RequestId,
  rootPath,
  type SessionId,
  type Sink,
  Timer,
  type Timestamp,
  timerFired,
} from "../../src/index.ts";
import {
  check,
  Group,
  InFlight,
  Node,
  noWorld,
  type Rng,
  Rng as RngClass,
  replay,
  Scenario,
  search,
  type World,
} from "../../src/test/index.ts";
import { found, foundString } from "./support.ts";

const ms = 1_000_000;
const timeout = 50 * ms;
const start = 1_000 * ms;

// ---------------------------------------------------------------------------
// Messages

type ClientAction =
  | { readonly kind: "client.action.ask"; readonly n: number }
  | { readonly kind: "client.action.answered"; readonly request: RequestId; readonly value: number }
  | { readonly kind: "client.action.timed_out"; readonly request: RequestId };

type ClientEffect =
  | { readonly kind: "client.effect.send"; readonly request: RequestId; readonly n: number }
  | { readonly kind: "client.effect.arm"; readonly request: RequestId };

/** The server's answer, as the network delivers it. */
type Answer = {
  readonly kind: "client.answer";
  readonly request: RequestId;
  readonly value: number;
};

type Serve = { readonly kind: "server.serve"; readonly request: RequestId; readonly n: number };

type Respond = {
  readonly kind: "server.respond";
  readonly request: RequestId;
  readonly value: number;
};

/** A client's question, as the network delivers it. */
type Question = {
  readonly kind: "server.question";
  readonly request: RequestId;
  readonly n: number;
};

const answers = message<Answer>("client.answer");
const questions = message<Question>("server.question");

// ---------------------------------------------------------------------------
// The client's State

interface ClientState {
  /** This run's session: the requests it makes carry it. */
  readonly session: SessionId;
  readonly pending: Pending<number>;
  readonly answered: ReadonlyArray<readonly [number, number]>;
  readonly timedOut: readonly number[];
  /** Requests of an earlier run, given up on recovery. */
  readonly abandoned: readonly number[];
  /** Every request that ended (answered, timed out or given up), in request order: each ends once. */
  readonly settled: readonly RequestId[];
  /** Answers for no pending request: late, or given up. */
  readonly staleAnswers: number;
  /** Timeouts for a request already answered. */
  readonly staleTimeouts: number;
}

function clientState(session: SessionId): ClientState {
  return {
    session,
    pending: Pending.empty(),
    answered: [],
    timedOut: [],
    abandoned: [],
    settled: [],
    staleAnswers: 0,
    staleTimeouts: 0,
  };
}

// The set of ended requests, as a sorted list.
function settle(settled: readonly RequestId[], request: RequestId): readonly RequestId[] {
  if (settled.some((r) => r.equals(request))) return settled;
  return [...settled, request].sort(RequestId.compare);
}

// The application's recovery policy: the old run's requests are given up, so
// an answer to one, however it arrives, finds nothing pending.
function recovered(s: ClientState, session: SessionId): ClientState {
  let settled = s.settled;
  for (const [r] of s.pending.entries()) settled = settle(settled, r);
  return {
    ...s,
    abandoned: [...s.abandoned, ...s.pending.values()],
    settled,
    pending: Pending.empty(),
    session,
  };
}

// Requests made in every run so far: pending or ended.
const made = (s: ClientState): number => s.pending.size + s.settled.length;

function invariants(s: ClientState): string | undefined {
  const pending = s.pending.entries();
  const foreign = pending.find(([r]) => r.session !== s.session);
  if (foreign !== undefined) return `${foreign[0]} is pending from another run`;
  const wrong = s.answered.find(([n, value]) => value !== n * n);
  if (wrong !== undefined) return `${wrong[0]} answered ${wrong[1]}`;
  const both = pending.find(([r]) => s.settled.some((e) => e.equals(r)));
  if (both !== undefined) return `${both[0]} is both pending and ended`;
  const ended = s.answered.length + s.timedOut.length + s.abandoned.length;
  if (ended !== s.settled.length) {
    return `${ended} endings for ${s.settled.length} requests: one ended twice`;
  }
  return undefined;
}

// A comparable form: the table as its entries.
function clientRepr(s: ClientState) {
  return { ...s, pending: s.pending.entries() };
}

interface ServerState {
  readonly served: number;
}

// ---------------------------------------------------------------------------
// The network: the application's own model. A message travels for a seeded
// delay and is delivered to the address it was sent to, as a network
// callback would deliver it: into the worker lane. If that address is gone
// (the client restarted), the delivery is refused, and the network resends
// to the client's current address.

type ClientMount = Mount<typeof client>;
type ServerMount = Mount<typeof server>;

type NetMessage =
  | {
      readonly kind: "question";
      readonly request: RequestId;
      readonly n: number;
      readonly to: readonly [Sink, ServerMount];
    }
  | {
      readonly kind: "answer";
      readonly request: RequestId;
      readonly value: number;
      readonly to: readonly [Sink, ClientMount];
    };

class Net implements World {
  readonly #clock: ManualClock;
  readonly #rng: Rng;
  readonly #flights = new InFlight<NetMessage>();
  #client: readonly [Sink, ClientMount] | undefined = undefined;
  #server: readonly [Sink, ServerMount] | undefined = undefined;
  /** Extra delay for the next answer: the test's lever. */
  slowNextAnswer: number | undefined = undefined;
  /** Deliveries refused at an old address. */
  refused = 0;
  /** Resent to the current address after a refusal. */
  rerouted = 0;

  /** A network whose delays are drawn from `rng`. */
  constructor(rng: Rng, clock: ManualClock) {
    this.#rng = rng;
    this.#clock = clock;
  }

  attachClient(node: Node<ClientState, ClientServices>): void {
    this.#client = [node.sink, node.mount(rootPath(client))];
  }

  attachServer(node: Node<ServerState, ServerServices>): void {
    this.#server = [node.sink, node.mount(rootPath(server))];
  }

  get counters(): readonly [number, number] {
    return [this.refused, this.rerouted];
  }

  ask(request: RequestId, n: number): void {
    assert.ok(this.#server, "a server");
    this.#send({ kind: "question", request, n, to: this.#server }, 0);
  }

  answer(request: RequestId, value: number): void {
    assert.ok(this.#client, "a client");
    const extra = this.slowNextAnswer ?? 0;
    this.slowNextAnswer = undefined;
    this.#send({ kind: "answer", request, value, to: this.#client }, extra);
  }

  #send(m: NetMessage, extra: number): void {
    const delay = this.#rng.between(ms, 5 * ms) + extra;
    this.#flights.sendAt(this.#clock.now() + delay, m);
  }

  nextTime(): Timestamp | undefined {
    return this.#flights.nextTime();
  }

  advance(now: Timestamp): void {
    for (const m of this.#flights.due(now)) {
      if (m.kind === "question") {
        const [sink, mount] = m.to;
        const sent = sink.trySendToAsWorker(mount, questions, {
          kind: "server.question",
          request: m.request,
          n: m.n,
        });
        assert.ok(sent.ok, "the server is up");
        continue;
      }
      const [sink, mount] = m.to;
      const answer: Answer = { kind: "client.answer", request: m.request, value: m.value };
      const sent = sink.trySendToAsWorker(mount, answers, answer);
      if (sent.ok) continue;
      assert.equal(sent.error.kind, "closed", "unexpected send error");
      // The old route is refused; a valid new route carries the same old
      // request.
      this.refused++;
      assert.ok(this.#client, "a client");
      const [current, currentMount] = this.#client;
      assert.ok(
        current.trySendToAsWorker(currentMount, answers, answer).ok,
        "the current client is up",
      );
      this.rerouted++;
    }
  }
}

// ---------------------------------------------------------------------------
// The client: asks for squares, times each request out.

interface ClientServices {
  readonly net: Net;
  readonly timer: Timer;
}

const client = component<ClientState, ClientServices>()({
  name: "client",
  actions: message<ClientAction>("client.action"),
  effects: message<ClientEffect>("client.effect"),
  reduce(ctx, action) {
    switch (action.kind) {
      case "client.action.ask": {
        const request = ctx.newRequest();
        ctx.update((s) => ({ ...s, pending: s.pending.add(request, action.n) }));
        ctx.emitEffect({ kind: "client.effect.send", request, n: action.n });
        ctx.emitEffect({ kind: "client.effect.arm", request });
        break;
      }
      case "client.action.answered": {
        const s = ctx.state;
        const taken = s.pending.take(action.request);
        if (taken === undefined) {
          ctx.set({ ...s, staleAnswers: s.staleAnswers + 1 });
          break;
        }
        const [n, pending] = taken;
        ctx.set({
          ...s,
          pending,
          answered: [...s.answered, [n, action.value]],
          settled: settle(s.settled, action.request),
        });
        break;
      }
      case "client.action.timed_out": {
        const s = ctx.state;
        const taken = s.pending.take(action.request);
        if (taken === undefined) {
          ctx.set({ ...s, staleTimeouts: s.staleTimeouts + 1 });
          break;
        }
        const [n, pending] = taken;
        ctx.set({
          ...s,
          pending,
          timedOut: [...s.timedOut, n],
          settled: settle(s.settled, action.request),
        });
        break;
      }
    }
  },
  handle(ctx, effect) {
    switch (effect.kind) {
      case "client.effect.send":
        ctx.service.net.ask(effect.request, effect.n);
        break;
      case "client.effect.arm":
        ctx.service.timer.after(timeout, ctx.reply(timerFired), effect.request);
        break;
    }
  },
  register(r) {
    r.event(answers, (a, port) =>
      port.emitAction({ kind: "client.action.answered", request: a.request, value: a.value }),
    );
    r.event(timerFired, (f, port) =>
      port.emitAction({ kind: "client.action.timed_out", request: f.request }),
    );
  },
});

// ---------------------------------------------------------------------------
// The server: squares.

interface ServerServices {
  readonly net: Net;
}

const server = component<ServerState, ServerServices>()({
  name: "server",
  actions: message<Serve>("server.action"),
  effects: message<Respond>("server.effect"),
  reduce(ctx, { request, n }) {
    ctx.update((s) => ({ served: s.served + 1 }));
    ctx.emitEffect({ kind: "server.respond", request, value: n * n });
  },
  handle(ctx, { request, value }) {
    ctx.service.net.answer(request, value);
  },
  register(r) {
    r.event(questions, (q, port) =>
      port.emitAction({ kind: "server.serve", request: q.request, n: q.n }),
    );
  },
});

// ---------------------------------------------------------------------------
// The scenario

type ClientNode = Node<ClientState, ClientServices>;
type ServerNode = Node<ServerState, ServerServices>;

function clientNode(scenario: Scenario, net: Net, state: ClientState): ClientNode {
  const { timer, control } = Timer.simulated(scenario.clock);
  return Node.create("client", client, {
    state,
    services: { net, timer },
    session: state.session,
    clock: scenario.clock,
  })
    .withTimer(control)
    .check("client", invariants);
}

// The client restarted with the State its recovery policy keeps.
function restart(c: ClientNode, scenario: Scenario, net: Net, session: SessionId): void {
  const { timer, control } = Timer.simulated(scenario.clock);
  c.restart({ state: recovered(c.state, session), services: { net, timer }, session }).withTimer(
    control,
  );
  net.attachClient(c);
}

function serverNode(scenario: Scenario, net: Net): ServerNode {
  return Node.create("server", server, {
    state: { served: 0 },
    services: { net },
    session: 2,
    clock: scenario.clock,
  });
}

// Runs until nothing is held or ahead; fails on a stop of any other kind.
function settleAll(scenario: Scenario, nodes: readonly [ClientNode, ServerNode], net: Net): void {
  const stop = scenario.runUntil(nodes, net, { steps: 1_000, until: () => false });
  assert.equal(stop, "quiet", scenario.pending(nodes, net));
}

function ask(c: ClientNode, n: number): void {
  c.dispatch(c.mount(rootPath(client)), { kind: "client.action.ask", n });
}

function run(seed: number) {
  const scenario = new Scenario(seed, start);
  const net = new Net(new RngClass(seed), scenario.clock);
  const c = clientNode(scenario, net, clientState(1));
  const s = serverNode(scenario, net);
  net.attachClient(c);
  net.attachServer(s);
  const nodes = [c, s] as const;

  // 1. Answered in time.
  ask(c, 1);
  settleAll(scenario, nodes, net);
  assert.deepEqual(c.state.answered, [[1, 1]]);
  // Settling ran on to the timeout, which found the request answered.
  assert.equal(c.state.staleTimeouts, 1);

  // 2. The answer comes after the timeout: the timeout wins, the late
  // answer is ignored.
  net.slowNextAnswer = 2 * timeout;
  ask(c, 2);
  settleAll(scenario, nodes, net);
  assert.deepEqual(c.state.timedOut, [2]);
  assert.equal(c.state.staleAnswers, 1);

  // 3. The client restarts while the answer to 3 is in flight to its old
  // address.
  ask(c, 3);
  const stop = scenario.runUntil(nodes, net, { steps: 100, until: () => s.state.served === 3 });
  assert.equal(stop, "reached", scenario.pending(nodes, net));
  restart(c, scenario, net, 3);
  settleAll(scenario, nodes, net);
  // The old route refused the answer; through the new route it reached a
  // run that gave the request up, so it was ignored.
  assert.deepEqual(net.counters, [1, 1]);
  assert.deepEqual(c.state.abandoned, [3]);
  assert.equal(c.state.staleAnswers, 2);

  // 4. The new run works.
  ask(c, 4);
  settleAll(scenario, nodes, net);
  assert.deepEqual(c.state.answered, [
    [1, 1],
    [4, 16],
  ]);
  assert.equal(c.state.staleTimeouts, 2);

  // An invariant across both Stores: every question reached the server once.
  assert.equal(s.state.served, 4);
  assert.equal(invariants(c.state), undefined);
  return {
    log: [...scenario.log],
    client: clientRepr(c.state),
    server: s.state,
    network: net.counters,
  };
}

describe("the scenario", () => {
  test("the scenario repeats from its seed", () => {
    assert.deepEqual(run(7), run(7), "the same seed made different decisions");
  });

  test("every seed reaches the same outcome by its own timing", () => {
    // Request IDs carry their execution's number, which differs by seed:
    // the requests that ended are compared by count.
    const untimed = (o: ReturnType<typeof run>) => ({
      client: { ...o.client, settled: o.client.settled.length },
      server: o.server,
      network: o.network,
    });
    const outcomes = [1, 2, 3, 4, 5].map(run);
    const first = outcomes[0] as ReturnType<typeof run>;
    for (const o of outcomes.slice(1)) assert.deepEqual(untimed(o), untimed(first));
    // The network's delays differ by seed, and so do the steps' times.
    assert.ok(outcomes.some((o) => o.log.join("\n") !== first.log.join("\n")));
  });
});

// ---------------------------------------------------------------------------
// A focused transition test from a validated fixture: a client mid-request,
// whose pending request, armed timer and session agree with its State.

/** Builds a client State with requests already pending, and checks the domain's invariants before any test uses it. */
class Fixture {
  #state: ClientState;
  #nextIndex = 0;

  constructor(session: SessionId) {
    this.#state = clientState(session);
  }

  /** A request made by execution `execution` of this run. */
  pending(execution: ExecutionId, n: number): RequestId {
    const request = new RequestId(this.#state.session, execution, this.#nextIndex++);
    this.#state = { ...this.#state, pending: this.#state.pending.add(request, n) };
    return request;
  }

  build(): ClientState {
    const wrong = invariants(this.#state);
    if (wrong !== undefined) assert.fail(`a valid fixture: ${wrong}`);
    return this.#state;
  }
}

function only(what: string, held: readonly HeldEvent[]): HeldEvent {
  assert.equal(held.length, 1, `${what}: ${held.length} held`);
  return held[0] as HeldEvent;
}

test("a transition from a fixture mid-request", () => {
  const clock = new ManualClock(start);
  const session = 10;
  const madeBy = start - 1;
  const fixture = new Fixture(session);
  const request = fixture.pending(madeBy, 7);
  const state = fixture.build();
  const net = new Net(new RngClass(0), clock);
  const { timer, control } = Timer.simulated(clock);
  const c = Node.create("client", client, { state, services: { net, timer }, session, clock })
    .withTimer(control)
    .check("client", invariants);
  const mount = c.mount(rootPath(client));

  // The Service work the fixture implies: the request's timeout is armed,
  // answering through a reply route of the Effect that armed it, on a
  // simulated Timer of the fixture's own.
  const reply = c.sink.replyFor(mount, timerFired, madeBy);
  assert.ok(reply, "a registered Event");
  const fixtureTimer = Timer.simulated(clock);
  fixtureTimer.timer.after(timeout, reply, request);

  // The transition under test: the answer arrives.
  const sent = c.sink.trySendToAsWorker(mount, answers, {
    kind: "client.answer",
    request,
    value: 49,
  });
  assert.ok(sent.ok, "the answer was refused");
  const held = only("one held Event", c.held());
  assert.deepEqual(
    [held.kind, held.path, held.session, held.lane],
    ["client.answer", "/", session, "worker"],
  );
  c.deliver(held.id);
  assert.deepEqual(c.state.answered, [[7, 49]]);
  assert.ok(c.state.pending.isEmpty());

  // Later, the timeout fires for a request no longer pending: ignored.
  clock.advance(timeout);
  assert.equal(fixtureTimer.control.fireDue(), 1);
  c.deliver(only("the timeout", c.held()).id);
  assert.equal(c.state.staleTimeouts, 1);
  assert.deepEqual(c.state.timedOut, []);
});

// ---------------------------------------------------------------------------
// A composite on the real Store: the guide's shop, its cart and payment
// children and its gateway all real, the gateway's answer held until
// delivered.

test("a composite runs its real children", () => {
  const clock = new ManualClock(start);
  const shop = Node.ofProtocol("shop", protocol(), {
    state: empty,
    services: { gateway: approveUpTo(100) },
    session: 20,
    clock,
  }).check("paid within the gateway's limit", (s: ShopState) =>
    s.payments.paid.every((p) => p <= 100) ? undefined : `paid [${s.payments.paid.join(", ")}]`,
  );
  const cart = shop.mount(rootPath(shopRoot).child(cartSlot));
  shop.dispatch(cart, { kind: "cart.add", item: "tea", price: 4 });
  shop.dispatch(cart, { kind: "cart.checkout" });

  // The cart's Output, the root's Pay and the payments child's Charge all
  // ran; the gateway answered at once, and its answer is held.
  assert.equal(shop.state.orders, 1);
  assert.equal(shop.state.payments.pending.size, 1);
  const answer = only("the gateway's answer", shop.held());
  assert.deepEqual([answer.kind, answer.path], ["payments.charged", "/payments"]);
  assert.equal(shop.inspect<Charged>(answer.id, charged)?.approved, true);
  shop.deliver(answer.id);
  assert.deepEqual(shop.state.payments.paid, [4]);
  const scenario = new Scenario(0, start);
  assert.equal(scenario.runUntil([shop], noWorld, { steps: 10, until: () => false }), "quiet");
});

// ---------------------------------------------------------------------------
// Generated runs: the same two Stores, driven by steps drawn from one stream
// of choices, which also sets the network's delays.

/** A failure planted in a generated run, for shrinking to find. */
type Planted =
  | "none"
  /** The client claims it never times out, which a slow enough answer breaks. */
  | "neverTimesOut"
  /**
   * A progress property posing as an invariant: the server served every
   * question asked, which fails while one is in flight.
   */
  | "servedEveryQuestion";

/** One generated run, with `planted` failures. */
function generated(rng: Rng, planted: Planted): void {
  const scenario = Scenario.withRng(rng, start);
  const net = new Net(rng, scenario.clock);

  // Across both Stores, while work is in flight and the client restarts:
  // the server never served more questions than the client has made.
  const pair = new Group<number>("pair");
  pair.check("served at most what was asked", (views) => {
    const asked = views.get("client");
    const served = views.get("server");
    return asked !== undefined && served !== undefined && served > asked
      ? `served ${served} of ${asked}`
      : undefined;
  });
  if (planted === "servedEveryQuestion") {
    pair.check("served every question", (views) => {
      const asked = views.get("client");
      const served = views.get("server");
      return asked !== undefined && served !== undefined && served !== asked
        ? `served ${served} of ${asked}`
        : undefined;
    });
  }
  const c = clientNode(scenario, net, clientState(1)).publish(pair, made);
  if (planted === "neverTimesOut") {
    c.check("never times out", (s) =>
      s.timedOut.length === 0 ? undefined : `${s.timedOut[0]} timed out`,
    );
  }
  const s = serverNode(scenario, net).publish(pair, (state) => state.served);
  net.attachClient(c);
  net.attachServer(s);
  const nodes = [c, s] as const;
  let asks = 0;
  let session = 2;
  while (rng.more()) {
    switch (rng.below(4)) {
      case 0:
        scenario.step(nodes, net);
        break;
      case 1:
        ask(c, rng.below(10));
        asks++;
        break;
      case 2:
        net.slowNextAnswer = ms * rng.below(100);
        break;
      default:
        session++;
        restart(c, scenario, net, session);
    }
  }
  const stop = scenario.runUntil(nodes, net, { steps: 10_000, until: () => false });
  assert.equal(stop, "quiet", scenario.pending(nodes, net));

  // Across both Stores, once quiet: every question reached the server, and
  // every request ended one way.
  assert.equal(s.state.served, asks);
  assert.ok(c.state.pending.isEmpty());
  assert.equal(c.state.answered.length + c.state.timedOut.length + c.state.abandoned.length, asks);
}

describe("generated runs", () => {
  test("generated runs keep every invariant", () => {
    check((rng) => generated(rng, "none"));
  });

  test("a planted failure shrinks to a slow answer after one question", () => {
    const f = found(search({}, (rng) => generated(rng, "neverTimesOut")));
    assert.equal(f.key, 'node client: invariant "never times out"');
    assert.ok(f.choices.length < f.original, foundString(f));
    // What is left, choice by choice: a step (more), Ask, n = 0, the
    // question's network delay (the shortest, 1 ms); a step, slow the next
    // answer, by 49 ms; no more steps; the answer's own delay (1 ms). The
    // answer then arrives 1 + 1 + 49 = 51 ms in, past the 50 ms timeout; by
    // 48 it would arrive at 50 ms, delivered before the timer that fires at
    // the same time, and answered in time.
    assert.deepEqual(f.choices, [1, 1, 0, 0, 1, 2, 49, 0, 0], foundString(f));
    // Found where the Rust port finds it, shrunk in as many runs.
    assert.deepEqual([f.seed, f.original, f.shrinks], [4, 27, 314], foundString(f));
    // The list repeats the failure.
    assert.throws(() => replay(f.choices, (rng) => generated(rng, "neverTimesOut")));
  });

  test("progress posing as an invariant fails while a question is in flight", () => {
    const f = found(search({}, (rng) => generated(rng, "servedEveryQuestion")));
    assert.equal(f.key, 'group pair: invariant "served every question"');
    // A step, Ask, n = 0, and the question's network delay (drawn as it is
    // sent): the client has made a request the server has not seen yet.
    assert.deepEqual(f.choices, [1, 1, 0, 0], foundString(f));
    assert.deepEqual([f.seed, f.original, f.shrinks], [0, 13, 92], foundString(f));
  });
});

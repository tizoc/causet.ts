// Each of the P2P component's contracts, step by step, on one node whose
// transport and server record what they are asked, and whose transport
// callbacks the tests send by hand. The Rust port's
// examples/p2p-node/tests/contracts.rs, test for test, as the OCaml port has
// them; the Rust port's compile_fail doc tests are in examples/p2p's tests.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ManualClock, type Mount, payloadAs, type Reply, rootPath, Timer } from "causet";
import { TraceLog } from "causet/observers";
import { Node } from "causet/test";
import {
  type ConnectionId,
  connectionId,
  correlation,
  type DialId,
  dialing,
  connections as heldConnections,
  inboundCount,
  isDialing,
  isReady,
  maxConnections,
  type P2pOutput,
  type PeerId,
  peerId,
  rpcTimeout,
  servingTimeout,
  type TransportEvent,
  type Wire,
  type WireId,
  wireId,
} from "p2p";
import {
  invariants,
  type NodeServices,
  type NodeState,
  node,
  nodeAction,
  nodeP2p,
  nodeState,
  type Outcome,
  type Policy,
  p2pSlot,
  type ReplyToken,
  type Req,
  type Resp,
  respOf,
  type Served,
} from "../src/index.ts";

type Asked =
  | { readonly kind: "dial"; readonly peer: PeerId; readonly dial: DialId }
  | {
      readonly kind: "send";
      readonly peer: PeerId;
      readonly connection: ConnectionId;
      readonly message: Wire<Req, Resp>;
    }
  | { readonly kind: "close"; readonly peer: PeerId; readonly connection: ConnectionId };

interface Serve {
  readonly token: ReplyToken;
  readonly request: Req;
  readonly reply: Reply<Served>;
}

interface Record {
  /** In the order asked. */
  readonly asked: Asked[];
  serves: Serve[];
  /** P2P's Outputs, in the order the node lowered them. */
  readonly outputs: string[];
}

const outputNames: ReadonlyMap<P2pOutput<Req, Resp>["kind"], string> = new Map([
  ["p2p.peer_ready", "ready"],
  ["p2p.peer_disconnected", "gone"],
  ["p2p.rpc_request_started", "started"],
  ["p2p.rpc_response_received", "answered"],
  ["p2p.rpc_timed_out", "timed out"],
  ["p2p.rpc_request_aborted", "aborted"],
  ["p2p.rpc_failed", "failed"],
  ["p2p.rpc_request_received", "received"],
  ["p2p.rpc_request_expired", "expired"],
  ["p2p.rpc_request_dropped", "dropped"],
]);

const peer = peerId(7);
const me = peerId(1);

interface Fixture {
  readonly node: Node<NodeState, NodeServices>;
  readonly mount: Mount<typeof node>;
  readonly p2p: Mount<typeof nodeP2p.component>;
  readonly record: Record;
  readonly clock: ManualClock;
}

function fixture(): Fixture {
  const record: Record = { asked: [], serves: [], outputs: [] };
  const clock = new ManualClock(1_000_000_000);
  const { timer, control } = Timer.simulated(clock);
  const services: NodeServices = {
    p2p: {
      transport: {
        dial: (peer, dial) => record.asked.push({ kind: "dial", peer, dial }),
        send: (peer, connection, message) =>
          record.asked.push({ kind: "send", peer, connection, message }),
        close: (peer, connection) => record.asked.push({ kind: "close", peer, connection }),
      },
      timer,
    },
    server: { serve: (token, request, reply) => record.serves.push({ token, request, reply }) },
  };
  const n = Node.create("node", node, { state: nodeState(me), services, session: 1, clock })
    .withTimer(control)
    .check("node", invariants);
  // Records the kind of every P2P Output the node lowers, with its peer.
  n.store.addObserver({
    actionStart(_, payload) {
      const action = payloadAs(payload, nodeAction);
      if (action?.kind !== "node.from_p2p") return;
      record.outputs.push(`${outputNames.get(action.output.kind)} ${action.output.peer}`);
    },
  });
  const root = rootPath(node);
  return { node: n, mount: n.mount(root), p2p: n.mount(root.child(p2pSlot)), record, clock };
}

const state = (f: Fixture): NodeState => f.node.state;

function act(f: Fixture, action: Parameters<Node<NodeState, NodeServices>["dispatch"]>[1]): void {
  f.node.dispatch(f.mount, action);
}

function deliverAll(f: Fixture): void {
  while (f.node.deliverNext() !== undefined) {}
}

function callback(f: Fixture, event: TransportEvent<Req, Resp>): void {
  const sent = f.node.sink.trySendToAsWorker(f.p2p, nodeP2p.transportEvent, event);
  assert.ok(sent.ok, "the callback was not sent");
  deliverAll(f);
}

/** The dials asked of the transport, in order. */
function dials(f: Fixture): DialId[] {
  return f.record.asked.flatMap((a) => (a.kind === "dial" ? [a.dial] : []));
}

function last<T>(list: readonly T[]): T {
  assert.ok(list.length > 0, "none");
  return list[list.length - 1] as T;
}

function connected(f: Fixture, connection: number, dial: DialId | undefined): void {
  callback(f, { kind: "p2p.connected", peer, connection: connectionId(connection), dial });
}

/** The last dial, answered on `connection`. */
function dialed(f: Fixture, connection: number): void {
  connected(f, connection, last(dials(f)));
}

/** A connection the peer opened. */
function opened(f: Fixture, connection: number): void {
  connected(f, connection, undefined);
}

function closes(f: Fixture): ConnectionId[] {
  return f.record.asked.flatMap((a) => (a.kind === "close" ? [a.connection] : []));
}

function connections(f: Fixture): readonly ConnectionId[] {
  return heldConnections(state(f).p2p, peer);
}

function closed(f: Fixture, connection: number): void {
  callback(f, { kind: "p2p.closed", peer, connection: connectionId(connection) });
}

function after(f: Fixture, duration: number): void {
  f.clock.advance(duration);
  f.node.fireTimers();
  deliverAll(f);
}

function outcome(f: Fixture, tag: number): Outcome | undefined {
  const fetch = state(f).fetches.get(correlation(tag));
  assert.ok(fetch !== undefined, `fetch ${tag}`);
  return fetch.outcome;
}

/** The last request sent to the peer, with its wire ID. */
function lastRequest(f: Fixture): { connection: ConnectionId; wire: WireId; request: Req } {
  for (let i = f.record.asked.length - 1; i >= 0; i--) {
    const a = f.record.asked[i] as Asked;
    if (a.kind === "send" && a.message.kind === "request") {
      return { connection: a.connection, wire: a.message.wire, request: a.message.request };
    }
  }
  assert.fail("a request sent");
}

function responsesSent(f: Fixture): Array<readonly [ConnectionId, WireId, Resp | undefined]> {
  return f.record.asked.flatMap((a) =>
    a.kind === "send" && a.message.kind === "response"
      ? [[a.connection, a.message.wire, a.message.response] as const]
      : [],
  );
}

const request = (key: number, tag: number): Req => ({ key, tag });
const answer = (key: number, tag: number): Resp => respOf(peer, request(key, tag));
const mine = (key: number, tag: number): Resp => respOf(me, request(key, tag));

/** Takes the first serve the server was asked. */
function takeServe(f: Fixture): Serve {
  const [first, ...rest] = f.record.serves;
  assert.ok(first !== undefined, "a serve");
  f.record.serves = rest;
  return first;
}

function replyServed(f: Fixture, serve: Serve): void {
  const sent = serve.reply.trySendAsWorker({
    kind: "node.served",
    token: serve.token,
    response: respOf(me, serve.request),
  });
  assert.ok(sent.ok, "the answer was not sent");
  deliverAll(f);
}

const tokens = (f: Fixture): number => state(f).tokens.size;

function checkConnections(
  name: string,
  expected: readonly number[],
  actual: readonly ConnectionId[],
): void {
  assert.deepEqual([...actual], expected, name);
}

function checkOutputs(name: string, expected: readonly string[], f: Fixture): void {
  assert.deepEqual(f.record.outputs, expected, name);
}

function twoDials(f: Fixture): [DialId, DialId] {
  const d = dials(f);
  assert.equal(d.length, 2, `two dials: ${d.length}`);
  return [d[0] as DialId, d[1] as DialId];
}

function oneDial(f: Fixture): DialId {
  const d = dials(f);
  assert.equal(d.length, 1, `one dial: ${d.length}`);
  return d[0] as DialId;
}

function inbound(f: Fixture, connection: number, wire: number, key: number): void {
  const message: Wire<Req, Resp> = {
    kind: "request",
    wire: wireId(wire),
    request: request(key, wire),
  };
  callback(f, { kind: "p2p.received", peer, connection: connectionId(connection), message });
}

function respond(f: Fixture, connection: ConnectionId, wire: WireId, response: Resp): void {
  callback(f, {
    kind: "p2p.received",
    peer,
    connection,
    message: { kind: "response", wire, response },
  });
}

// ---------------------------------------------------------------------------
// The contracts

describe("contracts", () => {
  test("a fetch is started, routed and answered", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    assert.equal(f.record.asked.length, 1, "one dial asked");
    assert.equal(f.record.asked[0]?.kind, "dial");
    assert.equal(f.record.asked[0]?.peer, peer);
    dialed(f, 1);
    act(f, { kind: "node.fetch", peer, key: 3 });
    const { connection, wire, request: sent } = lastRequest(f);
    assert.deepEqual(sent, request(3, 0), "sent");
    assert.equal(state(f).routes.size, 1, "one route");

    respond(f, connection, wire, answer(3, 0));
    assert.deepEqual(outcome(f, 0), { kind: "answered", response: answer(3, 0) });
    assert.ok(state(f).routes.isEmpty(), "no route");
    checkOutputs("outputs", ["ready 7", "started 7", "answered 7"], f);
  });

  test("a stale callback cannot touch the connection that replaced it", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    closed(f, 1);
    opened(f, 2);
    act(f, { kind: "node.fetch", peer, key: 3 });
    const { connection, wire } = lastRequest(f);
    assert.equal(connection, 2, "on 2");

    // The old connection's answer, close and failure, delivered late.
    const stale = connectionId(1);
    respond(f, stale, wire, answer(3, 99));
    callback(f, { kind: "p2p.closed", peer, connection: stale });
    callback(f, {
      kind: "p2p.send_failed",
      peer,
      connection: stale,
      sent: { kind: "request", wire },
    });
    assert.equal(outcome(f, 0), undefined, "still out");
    checkConnections("connections", [2], connections(f));
  });

  // Section 26.10: a connection the peer opens is added beside the one in
  // use, which keeps its request; a new request goes on the one established
  // last. (Before, the newest number replaced the other, aborting the
  // request out on it.) A connection told again is inert.
  test("a connection the peer opens is added beside the one in use", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 2);
    act(f, { kind: "node.fetch", peer, key: 3 });
    opened(f, 1);
    checkConnections("both", [1, 2], connections(f));
    assert.equal(outcome(f, 0), undefined, "still out");
    dialed(f, 2);
    opened(f, 1);
    checkConnections("no close", [], closes(f));
    checkOutputs("outputs", ["ready 7", "started 7"], f);

    const { connection, wire } = lastRequest(f);
    assert.equal(connection, 2, "on 2");
    respond(f, connection, wire, answer(3, 0));
    act(f, { kind: "node.fetch", peer, key: 4 });
    assert.equal(lastRequest(f).connection, 1, "established last");
  });

  // Regression: two peers dialing each other at once, each numbering its own
  // connections. Each kept the one its numbers called newest, a different
  // one, and closed the other: both died. Each now keeps both.
  function simultaneousDial(inboundFirst: boolean): void {
    const a = fixture();
    const b = fixture();
    act(a, { kind: "node.connect", peer });
    act(b, { kind: "node.connect", peer });
    // X is a's dial and b's inbound; Y is b's dial and a's inbound. a numbers
    // them X 1 and Y 2, b numbers Y 1 and X 2.
    if (inboundFirst) {
      opened(a, 2);
      opened(b, 2);
      dialed(a, 1);
      dialed(b, 1);
    } else {
      dialed(a, 1);
      dialed(b, 1);
      opened(a, 2);
      opened(b, 2);
    }
    for (const end of [a, b]) {
      checkConnections("both", [1, 2], connections(end));
      checkConnections("no close", [], closes(end));
    }
  }

  test("a simultaneous dial keeps both connections, inbound first", () => simultaneousDial(true));
  test("a simultaneous dial keeps both connections, dial first", () => simultaneousDial(false));

  // Regression: the dial waited for, numbered when it started, was refused
  // because a connection the peer opened meanwhile had a greater number.
  test("the dial waited for is used whatever its number", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    opened(f, 2);
    closed(f, 2);
    dialed(f, 1);
    checkConnections("connections", [1], connections(f));
    checkConnections("no close", [], closes(f));
    checkOutputs("outputs", ["ready 7", "gone 7", "ready 7"], f);
  });

  // Regression: a dial's failure named no dial, so a cancelled dial's
  // failure ended the dial that replaced it.
  test("a cancelled dial's failure cannot end its replacement", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    act(f, { kind: "node.disconnect", peer });
    act(f, { kind: "node.connect", peer });
    const [cancelled, current] = twoDials(f);
    assert.ok(!cancelled.equals(current), "two dials");
    callback(f, { kind: "p2p.dial_failed", peer, dial: cancelled });
    assert.ok(isDialing(state(f).p2p, peer), "dialing");
    checkOutputs("only the disconnection's", ["gone 7"], f);
    dialed(f, 1);
    checkConnections("connections", [1], connections(f));

    // Its own failure, once answered, is stale too.
    callback(f, { kind: "p2p.dial_failed", peer, dial: current });
    checkConnections("connections", [1], connections(f));
  });

  // Regression: a cancelled dial's connection made the peer ready, though
  // the node had disconnected it.
  test("a cancelled dial's connection is closed, not used", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    act(f, { kind: "node.disconnect", peer });
    const cancelled = dials(f)[0] as DialId;
    connected(f, 1, cancelled);
    checkConnections("none", [], connections(f));
    checkConnections("closed", [1], closes(f));

    act(f, { kind: "node.connect", peer });
    connected(f, 2, cancelled);
    assert.ok(isDialing(state(f).p2p, peer), "dialing");
    checkConnections("closed", [1, 2], closes(f));
    dialed(f, 3);
    checkConnections("connections", [3], connections(f));
    checkOutputs("outputs", ["gone 7", "ready 7"], f);
  });

  // A connection the peer opens while a dial is out is used, the dial's
  // answer is added beside it, and when the first goes, its request is
  // aborted while the peer stays ready on the other.
  test("a request ends with its own connection while another stays", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    opened(f, 1);
    act(f, { kind: "node.fetch", peer, key: 3 });
    dialed(f, 2);
    checkConnections("both", [1, 2], connections(f));
    assert.equal(outcome(f, 0), undefined, "still out");
    closed(f, 1);
    assert.deepEqual(outcome(f, 0), { kind: "aborted" });
    checkConnections("connections", [2], connections(f));
    checkOutputs("outputs", ["ready 7", "started 7", "aborted 7"], f);
    act(f, { kind: "node.fetch", peer, key: 4 });
    assert.equal(lastRequest(f).connection, 2, "on 2");
  });

  // An answer comes on the connection its request went on: the same wire ID
  // on another connection answers nothing.
  test("an answer on another connection is inert", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    opened(f, 2);
    act(f, { kind: "node.fetch", peer, key: 3 });
    const { connection, wire } = lastRequest(f);
    assert.equal(connection, 2, "on 2");
    respond(f, connectionId(1), wire, answer(3, 99));
    assert.equal(outcome(f, 0), undefined, "still out");
    respond(f, connection, wire, answer(3, 0));
    assert.deepEqual(outcome(f, 0), { kind: "answered", response: answer(3, 0) });
  });

  // A peer cannot open connections without bound.
  test("a connection past the limit is closed", () => {
    const f = fixture();
    for (let connection = 1; connection <= maxConnections; connection++) opened(f, connection);
    const past = maxConnections + 1;
    opened(f, past);
    assert.equal(connections(f).length, maxConnections, "at the limit");
    checkConnections("closed", [past], closes(f));
  });

  test("a send that fails at once ends its request once, after it started", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    act(f, { kind: "node.fetch", peer, key: 3 });
    const { wire } = lastRequest(f);
    callback(f, {
      kind: "p2p.send_failed",
      peer,
      connection: connectionId(1),
      sent: { kind: "request", wire },
    });
    assert.deepEqual(outcome(f, 0), { kind: "failed" });
    checkOutputs("outputs", ["ready 7", "started 7", "failed 7", "gone 7"], f);
    // Its timeout, later, changes nothing.
    after(f, rpcTimeout);
    assert.deepEqual(outcome(f, 0), { kind: "failed" });
    assert.equal(f.record.outputs.length, 4, "no more outputs");
  });

  // Regression: a failed send of an answer to an inbound request was
  // reported as the outbound request's own send failing.
  test("a failed answer is not the request's failure", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    act(f, { kind: "node.fetch", peer, key: 3 });
    // Answered at once: a second send on the connection.
    inbound(f, 1, 0, 3);
    callback(f, {
      kind: "p2p.send_failed",
      peer,
      connection: connectionId(1),
      sent: { kind: "response", wire: wireId(0) },
    });
    assert.deepEqual(outcome(f, 0), { kind: "aborted" });
  });

  test("a disconnect reports the aborted request before the peer gone", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    act(f, { kind: "node.fetch", peer, key: 3 });
    act(f, { kind: "node.disconnect", peer });
    assert.deepEqual(outcome(f, 0), { kind: "aborted" });
    checkOutputs("outputs", ["ready 7", "started 7", "aborted 7", "gone 7"], f);
    assert.ok(
      f.record.asked.some((a) => a.kind === "close" && a.peer === peer && a.connection === 1),
      "closed",
    );
  });

  test("a request times out", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    act(f, { kind: "node.fetch", peer, key: 3 });
    after(f, rpcTimeout);
    assert.deepEqual(outcome(f, 0), { kind: "timed_out" });
  });

  test("one request per peer, and none to a peer not ready", () => {
    const f = fixture();
    act(f, { kind: "node.fetch", peer, key: 3 });
    assert.deepEqual(outcome(f, 0), { kind: "refused" }, "not ready");
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    act(f, { kind: "node.fetch", peer, key: 3 });
    act(f, { kind: "node.fetch", peer, key: 4 });
    assert.equal(outcome(f, 1), undefined, "out");
    assert.deepEqual(outcome(f, 2), { kind: "refused" }, "one at a time");
  });

  test("an inbound request is answered at once or later", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    inbound(f, 1, 0, 3);
    assert.deepEqual(responsesSent(f), [[1, 0, mine(3, 0)]], "answered at once");

    inbound(f, 1, 1, 30);
    assert.equal(tokens(f), 1, "one token");
    replyServed(f, takeServe(f));
    assert.deepEqual(responsesSent(f)[1], [1, 1, mine(30, 1)], "answered later");
    assert.equal(tokens(f), 0, "no token");
  });

  test("an answer that never comes expires and frees the peer's capacity", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    for (let wire = 0; wire <= 5; wire++) inbound(f, 1, wire, 30);
    assert.equal(f.record.serves.length, 5, "the sixth is past capacity");
    after(f, servingTimeout);
    assert.equal(tokens(f), 0, "no token");
    assert.equal(inboundCount(state(f).p2p), 0, "none pending");

    // A late answer is inert, and the capacity is back.
    replyServed(f, takeServe(f));
    assert.deepEqual(responsesSent(f), [], "nothing sent");
    inbound(f, 1, 6, 30);
    assert.equal(tokens(f), 1, "one token");
  });

  test("an answer for a request before a reconnect cannot answer its wire ID reused", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    inbound(f, 1, 0, 30);
    closed(f, 1);
    opened(f, 2);
    inbound(f, 2, 0, 31);

    replyServed(f, takeServe(f));
    assert.deepEqual(responsesSent(f), [], "nothing sent");
    assert.equal(tokens(f), 1, "one token");
  });

  test("the node's policy refuses its Intents and lets cleanup through", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    act(f, { kind: "node.fetch", peer, key: 3 });
    const off: Policy = { fetch: false, serve: false };
    act(f, { kind: "node.set_policy", policy: off });

    act(f, { kind: "node.fetch", peer, key: 4 });
    assert.deepEqual(outcome(f, 1), { kind: "refused" });
    inbound(f, 1, 0, 3);
    assert.deepEqual(responsesSent(f), [], "serving is off");

    // The request already out still times out, and the inbound expires.
    after(f, servingTimeout);
    assert.deepEqual(outcome(f, 0), { kind: "timed_out" });
    assert.equal(inboundCount(state(f).p2p), 0, "none pending");
  });

  // Provenance: an action lowered from a P2P Output names, in the trace, the
  // mount that emitted it and the execution that ran P2P's transition.
  test("a lowered Output names the P2P execution that made it", () => {
    const f = fixture();
    const log = new TraceLog();
    f.node.store.addObserver(log);
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    act(f, { kind: "node.fetch", peer, key: 3 });
    const { connection, wire } = lastRequest(f);
    respond(f, connection, wire, answer(3, 0));

    const entries = log.entries;
    const lowered = entries.filter((entry) => entry.kind.endsWith("from_p2p"));
    assert.equal(lowered.length, 3, "ready, started, answered");
    const origin = (entry: (typeof entries)[number]) => {
      assert.ok(entry.origin !== undefined, "a lowered action has an origin");
      return entry.origin;
    };
    for (const entry of lowered) {
      assert.equal(origin(entry).component, f.p2p.instance, "lowered from P2P");
      assert.equal(origin(entry).loweringOrdinal, 0, "lowering ordinal");
    }
    // The answer was lowered from P2P's own execution of the transport's
    // callback, at its path.
    const answered = origin(lowered[2] as (typeof entries)[number]).causal;
    const cause = entries.find((entry) => entry.id === answered);
    assert.equal(cause?.path, "/p2p");
    assert.equal(cause?.kind, "p2p.received");
  });

  // `maxInbound` is the peer's, over all its connections.
  test("inbound capacity is the peer's, over its connections", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    opened(f, 2);
    for (let wire = 0; wire <= 2; wire++) {
      inbound(f, 1, wire, 30);
      inbound(f, 2, wire, 30);
    }
    assert.equal(f.record.serves.length, 5, "the sixth is past capacity");
    assert.equal(inboundCount(state(f).p2p), 5, "pending");
  });

  // An inbound request whose connection goes while another stays is dropped,
  // and its late answer is inert; the peer stays ready.
  test("an inbound request is dropped with its connection", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    dialed(f, 1);
    opened(f, 2);
    inbound(f, 1, 0, 30);
    assert.equal(tokens(f), 1, "one token");
    closed(f, 1);
    assert.equal(tokens(f), 0, "no token");
    checkOutputs("outputs", ["ready 7", "received 7", "dropped 7"], f);

    replyServed(f, takeServe(f));
    assert.deepEqual(responsesSent(f), [], "nothing sent");
    checkConnections("connections", [2], connections(f));
  });

  // Regression: a peer whose last connection went while its dial was still
  // out was reported gone again when that dial failed.
  test("a peer is reported gone once when its dial then fails", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    opened(f, 2);
    closed(f, 2);
    assert.ok(isDialing(state(f).p2p, peer), "its dial is still out");
    callback(f, { kind: "p2p.dial_failed", peer, dial: dials(f)[0] as DialId });
    checkOutputs("outputs", ["ready 7", "gone 7"], f);
  });

  // Regression: the same, when the node then disconnects the peer. And a new
  // dial's failure is a report of its own.
  test("a peer is reported gone once when then disconnected", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    opened(f, 2);
    closed(f, 2);
    act(f, { kind: "node.disconnect", peer });
    checkOutputs("outputs", ["ready 7", "gone 7"], f);
    act(f, { kind: "node.connect", peer });
    callback(f, { kind: "p2p.dial_failed", peer, dial: dials(f)[1] as DialId });
    checkOutputs("outputs", ["ready 7", "gone 7", "gone 7"], f);
  });

  // Regression: told the peer gone while P2P's own dial was still out, the
  // node dialed again and was refused; when that dial failed, gone had been
  // told already, so the node never heard how its connect ended. The connect
  // now keeps the dial still out and renews its report: the dial's failure is
  // told, and so is its connection.
  test("a connect after gone keeps the dial still out and reports it", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    opened(f, 2);
    closed(f, 2);
    checkOutputs("outputs", ["ready 7", "gone 7"], f);
    act(f, { kind: "node.connect", peer });
    callback(f, { kind: "p2p.dial_failed", peer, dial: oneDial(f) });
    checkOutputs("outputs", ["ready 7", "gone 7", "gone 7"], f);

    const g = fixture();
    act(g, { kind: "node.connect", peer });
    opened(g, 2);
    closed(g, 2);
    act(g, { kind: "node.connect", peer });
    connected(g, 5, oneDial(g));
    checkConnections("connections", [5], connections(g));
    checkConnections("no close", [], closes(g));
    checkOutputs("outputs", ["ready 7", "gone 7", "ready 7"], g);
  });

  // Disconnect, then connect: the dial still out is cancelled, and a fresh
  // one made; the cancelled dial's connection is closed, its failure inert.
  test("a disconnect, then a connect, dials afresh", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    act(f, { kind: "node.disconnect", peer });
    act(f, { kind: "node.connect", peer });
    const [cancelled, fresh] = twoDials(f);
    callback(f, { kind: "p2p.dial_failed", peer, dial: cancelled });
    assert.ok(dialing(state(f).p2p, peer)?.equals(fresh), "the fresh dial is out");
    connected(f, 5, cancelled);
    checkConnections("closed", [5], closes(f));
    connected(f, 6, fresh);
    checkConnections("connections", [6], connections(f));
    checkOutputs("outputs", ["gone 7", "ready 7"], f);
  });

  // Regression: with a connect replacing the dial still out, two nodes whose
  // parents connect again whenever told the peer is gone never settled. Each
  // replaced dial's connection came, and was closed by its dialer; the other
  // end took that for a lost connection, connected again, and replaced its
  // own dial, whose connection then met the same fate. Every handshake
  // succeeded and none was kept. Now both end connected.
  //
  // Answered in the order made, the replaced dials did end, so the cycle
  // needs the order that kept it going: a dial its dialer no longer waits
  // for is answered first, the newest first, as a quicker handshake would be.
  test("two nodes retrying on gone end connected", () => {
    const a = fixture();
    const b = fixture();
    act(a, { kind: "node.connect", peer });
    act(b, { kind: "node.connect", peer });
    // B's dial is answered first, while A's is still out; then the
    // connection breaks, and both parents connect again.
    opened(a, 1);
    connected(b, 1, dials(b)[0] as DialId);
    closed(a, 1);
    act(a, { kind: "node.connect", peer });
    closed(b, 1);
    act(b, { kind: "node.connect", peer });
    // Every dial succeeds; a parent told the peer gone connects again.
    let out: Array<readonly [fromA: boolean, dial: DialId]> = [
      ...dials(a).map((d) => [true, d] as const),
      ...dials(b)
        .slice(1)
        .map((d) => [false, d] as const),
    ];
    let next = 10;
    while (out.length !== 0) {
      if (next >= 40) assert.fail(`no end: ${dials(a).length} and ${dials(b).length} dials`);
      const waits = ([fromA, dial]: readonly [boolean, DialId]): boolean =>
        dialing(state(fromA ? a : b).p2p, peer)?.equals(dial) ?? false;
      // The last entry whose dialer no longer waits for it, else the first.
      let index = 0;
      out.forEach((entry, i) => {
        if (!waits(entry)) index = i;
      });
      const [fromA, dial] = out[index] as readonly [boolean, DialId];
      out = out.filter((_, i) => i !== index);
      const [dialer, other] = fromA ? [a, b] : [b, a];
      opened(other, next);
      connected(dialer, next, dial);
      if (closes(dialer).includes(connectionId(next))) {
        closed(other, next);
        const made = dials(other).length;
        act(other, { kind: "node.connect", peer });
        if (dials(other).length > made) out = [...out, [!fromA, last(dials(other))]];
      }
      next++;
    }
    assert.ok(isReady(state(a).p2p, peer) && isReady(state(b).p2p, peer), "both ready");
    checkConnections("a closed none", [], closes(a));
    checkConnections("b closed none", [], closes(b));
  });

  // Regression: Disconnect cancels the dial still out also when a connection
  // the peer opened is held; a connect then dials afresh, and the cancelled
  // dial's connection is closed.
  test("a disconnect holding a connection cancels the dial too", () => {
    const f = fixture();
    act(f, { kind: "node.connect", peer });
    opened(f, 2);
    assert.ok(dialing(state(f).p2p, peer) !== undefined, "its dial is out");
    act(f, { kind: "node.disconnect", peer });
    assert.equal(dialing(state(f).p2p, peer), undefined, "its dial is cancelled");
    act(f, { kind: "node.connect", peer });
    const [cancelled, fresh] = twoDials(f);
    connected(f, 5, cancelled);
    checkConnections("closed", [2, 5], closes(f));
    connected(f, 6, fresh);
    checkConnections("connections", [6], connections(f));
    checkOutputs("outputs", ["ready 7", "gone 7", "ready 7"], f);
  });
});

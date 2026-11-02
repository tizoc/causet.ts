// A reusable peer-to-peer RPC component on causet, generic over its
// messages: it knows nothing of the node that mounts it. The Rust port's
// examples/p2p/src/lib.rs, transition for transition.
//
// - Connections. A peer has as many connections as are up, up to
//   `maxConnections`: the answer to the dial P2P waits for, and those the
//   peer opened. P2P never picks one of them to close, so the two ends of a
//   connection never have to agree on one. A connection goes when it closes,
//   when a send on it fails, or when the parent disconnects the peer; the
//   peer is ready while it holds one. Every transport callback carries the
//   connection it belongs to, and a dial's answer the `DialId` P2P gave it: a
//   callback of a connection P2P does not hold, or of a dial it no longer
//   waits for, changes nothing, and such a dial's connection is closed.
// - Outbound requests. At most one per peer, under a `Correlation` the
//   parent owns, sent on the connection established last and bound to it. A
//   request is started when P2P admits it: it allocates the `RpcId` (which
//   the parent cannot construct) and reports `p2p.rpc_request_started`
//   before any I/O. Every started request ends exactly once: answered, timed
//   out, aborted when its connection goes, or failed with its own send. The
//   abort is reported before the peer gone.
// - Inbound requests. At most `maxInbound` pending per peer, over its
//   connections, each identified by a fresh `InboundId`, whatever wire ID
//   the peer reused, and answered on the connection it came on. One is
//   answered at once or after asynchronous work, expires after
//   `servingTimeout`, and is dropped when its connection goes; a late answer
//   to it is inert.
//
// The parent sends Intents only: `P2pAction` is opaque, built from an Intent
// (`P2pAction.of`) and read through `intent()`; P2P's own transitions
// (transport callbacks, timers) are variants the parent cannot name.

import {
  type Component,
  component,
  Debug,
  debugCustom,
  type Message,
  message,
  RequestId,
  SortedMap,
  type Timer,
  timerFired,
} from "causet";

const second = 1_000_000_000;

/** How long an outbound request waits for its answer, in nanoseconds. */
export const rpcTimeout = 5 * second;
/** How long an inbound request waits for the node's answer, in nanoseconds. */
export const servingTimeout = 10 * second;
/** At most this many inbound requests pending per peer. */
export const maxInbound = 5;
/** At most this many connections per peer: a peer cannot open them without bound. */
export const maxConnections = 4;

/** A peer. */
export type PeerId = number & { readonly brand: "PeerId" };
/**
 * A connection, as this end's transport numbers it: unique among one peer's
 * connections, and never reused. It has no order: each end numbers its own,
 * and may number a dial when it starts.
 */
export type ConnectionId = number & { readonly brand: "ConnectionId" };
/** A request's ID on the wire, numbered per connection by its sender: a peer reuses them on its next connection. */
export type WireId = number & { readonly brand: "WireId" };
/** The parent's token for one outbound operation, unique among its outstanding ones. */
export type Correlation = number & { readonly brand: "Correlation" };

export function peerId(n: number): PeerId {
  return n as PeerId;
}

export function connectionId(n: number): ConnectionId {
  return n as ConnectionId;
}

export function wireId(n: number): WireId {
  return n as WireId;
}

export function correlation(n: number): Correlation {
  return n as Correlation;
}

// Made by the identity class's static block, which can reach its private
// constructor and field: only this module allocates an identity, or reads
// the request behind one.
let allocate: <N extends IdName>(name: N, request: RequestId) => Allocated<N>;
let requestOf: (id: Allocated<IdName>) => RequestId;

type IdName = "RpcId" | "DialId" | "InboundId";

/**
 * An identity P2P allocates: a request ID of the execution that made it,
 * named for what it identifies. Only P2P makes one; its constructor is
 * private, so a parent cannot:
 *
 * ```ts
 * // @ts-expect-error: only P2P allocates a request's identity.
 * new Allocated("RpcId", new RequestId(1, 1, 0));
 * ```
 *
 * Compare them with `equals`, never with `===`.
 */
export class Allocated<N extends IdName> {
  readonly #name: N;
  readonly #request: RequestId;
  /** Tells the three apart: the type checker does not compare private fields' types. */
  declare readonly __name: N;

  private constructor(name: N, request: RequestId) {
    this.#name = name;
    this.#request = request;
  }

  static {
    allocate = (name, request) => new Allocated(name, request);
    requestOf = (id) => id.#request;
  }

  /** Whether the two are the same identity. */
  equals(other: Allocated<N>): boolean {
    return this.#request.equals(other.#request);
  }

  /** Orders identities as their requests were made. */
  static compare<N extends IdName>(a: Allocated<N>, b: Allocated<N>): number {
    return RequestId.compare(a.#request, b.#request);
  }

  toString(): string {
    return `${this.#name}${this.#request}`;
  }

  /** As the Rust port prints it: `RpcId(RequestId { … })`. */
  [debugCustom](): string {
    return `${this.#name}(${Debug.debugValue(this.#request)})`;
  }
}

/** An outbound request, as P2P identifies it. */
export type RpcId = Allocated<"RpcId">;
/**
 * A dial, as P2P identifies it: fresh for every attempt, and echoed by the
 * transport's answer, so the answer to a dial P2P gave up (cancelled by a
 * disconnect) cannot end a later one.
 */
export type DialId = Allocated<"DialId">;
/**
 * An inbound request, as P2P identifies it: fresh for every request, so an
 * answer to one cannot reach another that reused its wire ID.
 */
export type InboundId = Allocated<"InboundId">;

/** Two optional identities are the same: both absent, or equal. */
function sameId<N extends IdName>(
  a: Allocated<N> | undefined,
  b: Allocated<N> | undefined,
): boolean {
  return a === undefined ? b === undefined : b !== undefined && a.equals(b);
}

/** What crosses a connection. */
export type Wire<Req, Resp> =
  | { readonly kind: "request"; readonly wire: WireId; readonly request: Req }
  | { readonly kind: "response"; readonly wire: WireId; readonly response: Resp | undefined };

// ---------------------------------------------------------------------------
// The transport

/** Which message a failed send was. */
export type Sent = { readonly kind: "request" | "response"; readonly wire: WireId };

/** The message `message` is, as a failed send names it. */
export function sentOf<Req, Resp>(message: Wire<Req, Resp>): Sent {
  return { kind: message.kind, wire: message.wire };
}

/**
 * The transport's callbacks, each naming the connection it belongs to. A
 * connection's `connected` comes once, before any other callback of it,
 * and none comes after its `closed` or `send_failed`.
 */
export type TransportEvent<Req, Resp> =
  /** A connection is up: the answer to `dial`, or, without one, a connection the peer opened. */
  | {
      readonly kind: "p2p.connected";
      readonly peer: PeerId;
      readonly connection: ConnectionId;
      readonly dial: DialId | undefined;
    }
  | { readonly kind: "p2p.dial_failed"; readonly peer: PeerId; readonly dial: DialId }
  | {
      readonly kind: "p2p.received";
      readonly peer: PeerId;
      readonly connection: ConnectionId;
      readonly message: Wire<Req, Resp>;
    }
  | { readonly kind: "p2p.closed"; readonly peer: PeerId; readonly connection: ConnectionId }
  /** The message `sent` could not be sent: the connection is unusable. */
  | {
      readonly kind: "p2p.send_failed";
      readonly peer: PeerId;
      readonly connection: ConnectionId;
      readonly sent: Sent;
    };

/** The transport: what P2P asks of it. Its answers arrive as `TransportEvent`s, sent to P2P's mount. */
export interface Transport<Req, Resp> {
  /** Answered by `p2p.connected` or `p2p.dial_failed`, carrying `dial`. */
  dial(peer: PeerId, dial: DialId): void;
  send(peer: PeerId, connection: ConnectionId, message: Wire<Req, Resp>): void;
  close(peer: PeerId, connection: ConnectionId): void;
}

/** P2P's Services. */
export interface P2pServices<Req, Resp> {
  readonly transport: Transport<Req, Resp>;
  /** Request timeouts and serving expiry. */
  readonly timer: Timer;
}

// ---------------------------------------------------------------------------
// State

export interface Outbound<Req> {
  readonly id: RpcId;
  readonly wire: WireId;
  readonly correlation: Correlation;
  readonly request: Req;
  /** The connection it was sent on, and is answered on. */
  readonly connection: ConnectionId;
}

export interface Inbound<Req> {
  readonly wire: WireId;
  readonly request: Req;
  /** The node is working on its answer. */
  readonly pending: boolean;
}

export interface Connection<Req> {
  /** When P2P saw it established, by its own count. */
  readonly established: number;
  readonly nextWire: number;
  readonly inbound: SortedMap<InboundId, Inbound<Req>>;
}

/** A peer: ready while it holds a connection, dialing while it holds none and waits for a dial, disconnected otherwise. */
export interface Peer<Req> {
  readonly connections: SortedMap<ConnectionId, Connection<Req>>;
  /** The dial P2P waits for an answer to, kept while connections the peer opened come and go. */
  readonly dial: DialId | undefined;
  readonly outbound: Outbound<Req> | undefined;
  /**
   * The parent was told the peer gone, and nothing since: not ready again,
   * and no `p2p.dial`, whether it made a dial or kept the one out.
   */
  readonly toldGone: boolean;
}

export interface P2pState<Req> {
  readonly peers: SortedMap<PeerId, Peer<Req>>;
  /** Connections established so far, for the order of `established`. */
  readonly established: number;
}

/** P2P holding nothing. */
export function emptyP2pState<Req>(): P2pState<Req> {
  return { peers: SortedMap.empty(), established: 0 };
}

function defaultPeer<Req>(): Peer<Req> {
  return {
    connections: SortedMap.empty(),
    dial: undefined,
    outbound: undefined,
    toldGone: false,
  };
}

/** The connection a new request goes on: the one established last. */
function newest<Req>(p: Peer<Req>): ConnectionId | undefined {
  let best: ConnectionId | undefined;
  let at = -1;
  // Rust's `max_by_key` keeps the last of equal keys; no two are equal.
  for (const [id, c] of p.connections) {
    if (c.established >= at) {
      best = id;
      at = c.established;
    }
  }
  return best;
}

/** The connection holding `inbound`. */
function holding<Req>(p: Peer<Req>, inbound: InboundId): ConnectionId | undefined {
  return p.connections.find((_, c) => c.inbound.has(inbound))?.[0];
}

function peerInboundCount<Req>(p: Peer<Req>): number {
  let n = 0;
  for (const c of p.connections.values()) n += c.inbound.size;
  return n;
}

/** Whether the peer holds a connection. */
export function isReady<Req>(state: P2pState<Req>, peer: PeerId): boolean {
  const p = state.peers.get(peer);
  return p !== undefined && !p.connections.isEmpty();
}

/** Whether the peer holds no connection and waits for a dial. */
export function isDialing<Req>(state: P2pState<Req>, peer: PeerId): boolean {
  const p = state.peers.get(peer);
  if (p === undefined) return false;
  return p.connections.isEmpty() && p.dial !== undefined;
}

/** The dial P2P waits for an answer to, if any. */
export function dialing<Req>(state: P2pState<Req>, peer: PeerId): DialId | undefined {
  return state.peers.get(peer)?.dial;
}

/** The peer's connections, in order. */
export function connections<Req>(state: P2pState<Req>, peer: PeerId): readonly ConnectionId[] {
  return state.peers.get(peer)?.connections.keys() ?? [];
}

/** Whether the peer's connection is one P2P holds. */
export function holdsConnection<Req>(
  state: P2pState<Req>,
  peer: PeerId,
  connection: ConnectionId,
): boolean {
  return state.peers.get(peer)?.connections.has(connection) ?? false;
}

/** The outbound requests out, by peer, in peer order. */
export function outbound<Req>(state: P2pState<Req>): Array<readonly [PeerId, Outbound<Req>]> {
  const out: Array<readonly [PeerId, Outbound<Req>]> = [];
  for (const [peer, p] of state.peers) if (p.outbound !== undefined) out.push([peer, p.outbound]);
  return out;
}

/** The peer's outbound request, if one is out. */
export function outboundTo<Req>(state: P2pState<Req>, peer: PeerId): Outbound<Req> | undefined {
  return state.peers.get(peer)?.outbound;
}

/** Whether one of the peer's connections holds this inbound request. */
export function holds<Req>(state: P2pState<Req>, peer: PeerId, inbound: InboundId): boolean {
  const p = state.peers.get(peer);
  return p !== undefined && holding(p, inbound) !== undefined;
}

/** The inbound requests pending, over every peer. */
export function inboundCount<Req>(state: P2pState<Req>): number {
  let n = 0;
  for (const p of state.peers.values()) n += peerInboundCount(p);
  return n;
}

/**
 * P2P's own invariants: an outbound request's connection is held, at most
 * `maxConnections` connections and `maxInbound` inbound requests per peer,
 * and no two inbound requests of a connection under one wire ID. What is
 * wrong, if anything.
 */
export function invariants<Req>(state: P2pState<Req>): string | undefined {
  for (const [peer, p] of state.peers) {
    if (p.outbound !== undefined && !p.connections.has(p.outbound.connection)) {
      return `PeerId(${peer})'s request is out on ConnectionId(${p.outbound.connection}), which it does not hold`;
    }
    if (p.connections.size > maxConnections) {
      return `PeerId(${peer}) has ${p.connections.size} connections`;
    }
    const inbound = peerInboundCount(p);
    if (inbound > maxInbound) return `PeerId(${peer}) has ${inbound} inbound requests`;
    for (const [id, connection] of p.connections) {
      const wires = new Set<WireId>();
      for (const i of connection.inbound.values()) wires.add(i.wire);
      if (wires.size !== connection.inbound.size) {
        return `PeerId(${peer}) holds two inbound requests under one wire ID on ConnectionId(${id})`;
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Input: Intents from the parent, and P2P's own transitions

/** What the parent asks of P2P. */
export type Intent<Req, Resp> =
  /**
   * Connect to the peer, once it holds no connection. A dial still out is
   * kept, and its outcome reported; this is how a parent retries when told
   * the peer gone.
   */
  | { readonly kind: "p2p.dial"; readonly peer: PeerId }
  /**
   * Close the peer's connections and cancel its dial. Followed by a dial, it
   * forces a fresh one, but it is no way to retry: the cancelled dial's
   * connection is closed when it comes, which the peer takes for a lost
   * connection.
   */
  | { readonly kind: "p2p.disconnect"; readonly peer: PeerId }
  | {
      readonly kind: "p2p.rpc_request";
      readonly peer: PeerId;
      readonly correlation: Correlation;
      readonly request: Req;
    }
  /** The node is working on an inbound request's answer. */
  | {
      readonly kind: "p2p.rpc_response_pending";
      readonly peer: PeerId;
      readonly inbound: InboundId;
    }
  | {
      readonly kind: "p2p.rpc_respond";
      readonly peer: PeerId;
      readonly inbound: InboundId;
      readonly response: Resp | undefined;
    };

type Inner<Req, Resp> =
  | { readonly kind: "intent"; readonly intent: Intent<Req, Resp> }
  | { readonly kind: "transport"; readonly event: TransportEvent<Req, Resp> }
  | { readonly kind: "timer"; readonly request: RequestId };

// Set by the action class's static block, as for identities: only this
// module builds an internal transition, or reads one.
let makeAction: <Req, Resp>(inner: Inner<Req, Resp>) => P2pAction<Req, Resp>;
let innerOf: <Req, Resp>(action: P2pAction<Req, Resp>) => Inner<Req, Resp>;

/**
 * P2P's input: an `Intent` from the parent, or one of P2P's own
 * transitions, which the parent can neither build nor name. Its
 * constructor is private: a parent builds one only with `P2pAction.of`.
 */
export class P2pAction<Req, Resp> {
  readonly #inner: Inner<Req, Resp>;

  private constructor(inner: Inner<Req, Resp>) {
    this.#inner = inner;
  }

  static {
    makeAction = <Req, Resp>(inner: Inner<Req, Resp>) => new P2pAction<Req, Resp>(inner);
    innerOf = <Req, Resp>(action: P2pAction<Req, Resp>) => action.#inner;
  }

  /** The Action carrying `intent`: the only one a parent can build. */
  static of<Req, Resp>(intent: Intent<Req, Resp>): P2pAction<Req, Resp> {
    return new P2pAction({ kind: "intent", intent });
  }

  /** The Intent it carries, if it is one: what a parent's policy reads. */
  intent(): Intent<Req, Resp> | undefined {
    return this.#inner.kind === "intent" ? this.#inner.intent : undefined;
  }

  /** The transport callback it carries, if it is one: what an observer reads. */
  transport(): TransportEvent<Req, Resp> | undefined {
    return this.#inner.kind === "transport" ? this.#inner.event : undefined;
  }

  /** Its kind: the Intent's, the callback's, or `p2p.timer_fired`. */
  kind(): string {
    const inner = this.#inner;
    switch (inner.kind) {
      case "intent":
        return inner.intent.kind;
      case "transport":
        return inner.event.kind;
      case "timer":
        return "p2p.timer_fired";
    }
  }

  /** As the Rust port prints it: `P2pAction(Intent(Dial { peer: 7 }))`. */
  [debugCustom](): string {
    const inner = this.#inner;
    switch (inner.kind) {
      case "intent":
        return `P2pAction(Intent(${Debug.debugValue(inner.intent)}))`;
      case "transport":
        return `P2pAction(Transport(${Debug.debugValue(inner.event)}))`;
      case "timer":
        return `P2pAction(TimerFired(${Debug.debugValue(inner.request)}))`;
    }
  }
}

export type P2pEffect<Req, Resp> =
  | { readonly kind: "p2p.dial"; readonly peer: PeerId; readonly dial: DialId }
  | {
      readonly kind: "p2p.send";
      readonly peer: PeerId;
      readonly connection: ConnectionId;
      readonly message: Wire<Req, Resp>;
    }
  | { readonly kind: "p2p.close"; readonly peer: PeerId; readonly connection: ConnectionId }
  /** `after` in nanoseconds. */
  | { readonly kind: "p2p.arm"; readonly timer: RequestId; readonly after: number };

/** A request's four identities, which every outbound Output carries. */
interface Identities<Req> {
  readonly peer: PeerId;
  readonly id: RpcId;
  readonly correlation: Correlation;
  readonly request: Req;
}

/** The facts P2P reports to its parent. Every outbound one carries the request's four identities. */
export type P2pOutput<Req, Resp> =
  /** Its first connection is up. */
  | { readonly kind: "p2p.peer_ready"; readonly peer: PeerId }
  /**
   * Its last connection went, or its dial failed, or the parent disconnected
   * it: reported once, until it is ready again or the parent connects
   * again. A dial may still be out (`dialing`); a new dial keeps it, and its
   * outcome is then reported.
   */
  | { readonly kind: "p2p.peer_disconnected"; readonly peer: PeerId }
  | ({ readonly kind: "p2p.rpc_request_started" } & Identities<Req>)
  | ({
      readonly kind: "p2p.rpc_response_received";
      readonly response: Resp | undefined;
    } & Identities<Req>)
  | ({ readonly kind: "p2p.rpc_timed_out" } & Identities<Req>)
  /** Its connection went. */
  | ({ readonly kind: "p2p.rpc_request_aborted" } & Identities<Req>)
  /** Its own send failed: its connection is gone too. */
  | ({ readonly kind: "p2p.rpc_failed" } & Identities<Req>)
  | {
      readonly kind: "p2p.rpc_request_received";
      readonly peer: PeerId;
      readonly inbound: InboundId;
      readonly request: Req;
    }
  /** Not answered within `servingTimeout`: dropped. */
  | { readonly kind: "p2p.rpc_request_expired"; readonly peer: PeerId; readonly inbound: InboundId }
  /** Its connection went before it was answered. */
  | {
      readonly kind: "p2p.rpc_request_dropped";
      readonly peer: PeerId;
      readonly inbound: InboundId;
    };

// ---------------------------------------------------------------------------
// The component

type Emission<Req, Resp> =
  | { readonly kind: "output"; readonly output: P2pOutput<Req, Resp> }
  | { readonly kind: "effect"; readonly effect: P2pEffect<Req, Resp> };

type Emits<Req, Resp> = Array<Emission<Req, Resp>>;

/**
 * Tells the parent the peer is gone, once: a peer whose last connection
 * went while its dial is still out is gone already when that dial fails or
 * is cancelled.
 */
function reportGone<Req, Resp>(emits: Emits<Req, Resp>, peer: PeerId, p: Peer<Req>): Peer<Req> {
  if (p.toldGone) return p;
  emits.push({ kind: "output", output: { kind: "p2p.peer_disconnected", peer } });
  return { ...p, toldGone: true };
}

/** How a connection went. */
type Ending =
  /** Closed by P2P too: the parent disconnected the peer. */
  | { readonly kind: "closedByP2p" }
  /** It closed. */
  | { readonly kind: "closedByTransport" }
  /** A send on it failed, this one. */
  | { readonly kind: "failed"; readonly sent: Sent };

const closedByP2p: Ending = { kind: "closedByP2p" };
const closedByTransport: Ending = { kind: "closedByTransport" };

/**
 * The peer's connection goes: its outbound request is aborted (or failed,
 * if the send that failed was its own) and its inbound requests dropped;
 * then, if it was the peer's last, the peer is reported gone.
 */
function dropConnection<Req, Resp>(
  emits: Emits<Req, Resp>,
  peer: PeerId,
  p: Peer<Req>,
  connection: ConnectionId,
  ending: Ending,
): Peer<Req> {
  const gone = p.connections.get(connection);
  if (gone === undefined) return p;
  let after: Peer<Req> = { ...p, connections: p.connections.delete(connection) };
  const ended = after.outbound;
  if (ended !== undefined && ended.connection === connection) {
    const failed =
      ending.kind === "failed" && ending.sent.kind === "request" && ending.sent.wire === ended.wire;
    const { id, correlation, request } = ended;
    emits.push({
      kind: "output",
      output: {
        kind: failed ? "p2p.rpc_failed" : "p2p.rpc_request_aborted",
        peer,
        id,
        correlation,
        request,
      },
    });
    after = { ...after, outbound: undefined };
  }
  for (const inbound of gone.inbound.keys()) {
    emits.push({ kind: "output", output: { kind: "p2p.rpc_request_dropped", peer, inbound } });
  }
  if (ending.kind !== "closedByTransport") {
    emits.push({ kind: "effect", effect: { kind: "p2p.close", peer, connection } });
  }
  return after.connections.isEmpty() ? reportGone(emits, peer, after) : after;
}

function intentEnabled<Req, Resp>(state: P2pState<Req>, intent: Intent<Req, Resp>): boolean {
  const p = state.peers.get(intent.peer);
  switch (intent.kind) {
    // Whenever the peer holds no connection: a dial still out is kept and
    // its outcome reported, so a parent told the peer gone always hears
    // again.
    case "p2p.dial":
      return p === undefined || p.connections.isEmpty();
    case "p2p.disconnect":
      return p !== undefined && (!p.connections.isEmpty() || p.dial !== undefined);
    case "p2p.rpc_request":
      return p !== undefined && !p.connections.isEmpty() && p.outbound === undefined;
    case "p2p.rpc_response_pending": {
      if (p === undefined) return false;
      const connection = holding(p, intent.inbound);
      if (connection === undefined) return false;
      const i = p.connections.get(connection)?.inbound.get(intent.inbound);
      return i !== undefined && !i.pending;
    }
    case "p2p.rpc_respond":
      return holds(state, intent.peer, intent.inbound);
  }
}

function transportEnabled<Req, Resp>(
  state: P2pState<Req>,
  event: TransportEvent<Req, Resp>,
): boolean {
  switch (event.kind) {
    // A callback of a connection P2P does not hold is stale: it cannot touch
    // the connections P2P has.
    case "p2p.received":
    case "p2p.closed":
    case "p2p.send_failed":
      return holdsConnection(state, event.peer, event.connection);
    // Only the dial P2P waits for can fail.
    case "p2p.dial_failed":
      return sameId(dialing(state, event.peer), event.dial);
    // Admitted whatever its dial: a cancelled dial's connection is closed.
    case "p2p.connected":
      return true;
  }
}

function isEnabled<Req, Resp>(state: P2pState<Req>, action: P2pAction<Req, Resp>): boolean {
  const inner = innerOf(action);
  switch (inner.kind) {
    case "intent":
      return intentEnabled(state, inner.intent);
    case "transport":
      return transportEnabled(state, inner.event);
    case "timer":
      return true;
  }
}

function withPeer<Req>(state: P2pState<Req>, peer: PeerId, p: Peer<Req>): P2pState<Req> {
  return { ...state, peers: state.peers.set(peer, p) };
}

function withConnection<Req>(p: Peer<Req>, id: ConnectionId, c: Connection<Req>): Peer<Req> {
  return { ...p, connections: p.connections.set(id, c) };
}

/** What reducing one Action did: the State it leaves, and what it emits, in order. */
interface Reduced<Req, Resp> {
  state: P2pState<Req>;
  readonly emits: Emits<Req, Resp>;
}

// A reducer's view of its context: the State, and the request IDs it makes.
interface Scope<Req> {
  readonly state: P2pState<Req>;
  newRequest(): RequestId;
}

function intentReduce<Req, Resp>(
  ctx: Scope<Req>,
  out: Reduced<Req, Resp>,
  intent: Intent<Req, Resp>,
): void {
  const state = ctx.state;
  const emits = out.emits;
  switch (intent.kind) {
    case "p2p.dial": {
      const { peer } = intent;
      // A dial still out is kept: replacing it would close its connection
      // when it comes, which the peer would take for a lost connection and
      // retry, replacing its own. The transport answers every dial;
      // Disconnect, then Dial, forces a fresh one, which is no way to retry.
      const kept = dialing(state, peer);
      const dial = kept ?? allocate("DialId", ctx.newRequest());
      // Its outcome is reported, whether gone was told already or not.
      let p: Peer<Req> = { ...(state.peers.get(peer) ?? defaultPeer()), toldGone: false };
      if (kept === undefined) {
        p = { ...p, dial };
        emits.push({ kind: "effect", effect: { kind: "p2p.dial", peer, dial } });
      }
      out.state = withPeer(state, peer, p);
      return;
    }
    case "p2p.disconnect": {
      const { peer } = intent;
      const found = state.peers.get(peer);
      if (found === undefined) return;
      const wasDialing = found.connections.isEmpty() && found.dial !== undefined;
      let p: Peer<Req> = { ...found, dial: undefined };
      for (const connection of found.connections.keys()) {
        p = dropConnection(emits, peer, p, connection, closedByP2p);
      }
      if (wasDialing) p = reportGone(emits, peer, p);
      out.state = withPeer(state, peer, p);
      return;
    }
    case "p2p.rpc_request": {
      const { peer, correlation, request } = intent;
      const id = allocate("RpcId", ctx.newRequest());
      const p = state.peers.get(peer);
      if (p === undefined) return;
      const connection = newest(p);
      if (connection === undefined) return;
      const sentOn = p.connections.get(connection) as Connection<Req>;
      const wire = wireId(sentOn.nextWire);
      const sent = withConnection(p, connection, { ...sentOn, nextWire: sentOn.nextWire + 1 });
      out.state = withPeer(state, peer, {
        ...sent,
        outbound: { id, wire, correlation, request, connection },
      });
      emits.push({
        kind: "output",
        output: { kind: "p2p.rpc_request_started", peer, id, correlation, request },
      });
      emits.push({
        kind: "effect",
        effect: { kind: "p2p.send", peer, connection, message: { kind: "request", wire, request } },
      });
      emits.push({
        kind: "effect",
        effect: { kind: "p2p.arm", timer: requestOf(id), after: rpcTimeout },
      });
      return;
    }
    case "p2p.rpc_response_pending": {
      const { peer, inbound } = intent;
      const p = state.peers.get(peer);
      if (p === undefined) return;
      const connection = holding(p, inbound);
      if (connection === undefined) return;
      const c = p.connections.get(connection) as Connection<Req>;
      const pending = c.inbound.get(inbound);
      if (pending === undefined) return;
      const marked = { ...c, inbound: c.inbound.set(inbound, { ...pending, pending: true }) };
      out.state = withPeer(state, peer, withConnection(p, connection, marked));
      return;
    }
    case "p2p.rpc_respond": {
      const { peer, inbound, response } = intent;
      const p = state.peers.get(peer);
      if (p === undefined) return;
      // On the connection it came on.
      const connection = holding(p, inbound);
      if (connection === undefined) return;
      const c = p.connections.get(connection) as Connection<Req>;
      const answered = c.inbound.get(inbound);
      if (answered === undefined) return;
      const left = { ...c, inbound: c.inbound.delete(inbound) };
      out.state = withPeer(state, peer, withConnection(p, connection, left));
      emits.push({
        kind: "effect",
        effect: {
          kind: "p2p.send",
          peer,
          connection,
          message: { kind: "response", wire: answered.wire, response },
        },
      });
      return;
    }
  }
}

function transportReduce<Req, Resp>(
  ctx: Scope<Req>,
  out: Reduced<Req, Resp>,
  event: TransportEvent<Req, Resp>,
): void {
  const state = ctx.state;
  const emits = out.emits;
  switch (event.kind) {
    case "p2p.connected": {
      const { peer, connection, dial } = event;
      const established = state.established;
      let p = state.peers.get(peer) ?? defaultPeer<Req>();
      // Told again: it is held already.
      if (p.connections.has(connection)) {
        out.state = withPeer(state, peer, p);
        return;
      }
      const answers = dial !== undefined && sameId(dial, p.dial);
      if (answers) p = { ...p, dial: undefined };
      // A cancelled dial's connection, or one too many: closed.
      if ((dial !== undefined && !answers) || p.connections.size >= maxConnections) {
        emits.push({ kind: "effect", effect: { kind: "p2p.close", peer, connection } });
        out.state = withPeer(state, peer, p);
        return;
      }
      const first = p.connections.isEmpty();
      p = withConnection(p, connection, {
        established,
        nextWire: 0,
        inbound: SortedMap.empty(Allocated.compare),
      });
      if (first) {
        p = { ...p, toldGone: false };
        emits.push({ kind: "output", output: { kind: "p2p.peer_ready", peer } });
      }
      out.state = { peers: state.peers.set(peer, p), established: established + 1 };
      return;
    }
    case "p2p.dial_failed": {
      const { peer } = event;
      const found = state.peers.get(peer);
      if (found === undefined) return;
      let p: Peer<Req> = { ...found, dial: undefined };
      if (p.connections.isEmpty()) p = reportGone(emits, peer, p);
      out.state = withPeer(state, peer, p);
      return;
    }
    case "p2p.received": {
      const { peer, connection, message: wire } = event;
      if (wire.kind === "request") {
        const inbound = allocate("InboundId", ctx.newRequest());
        const p = state.peers.get(peer);
        if (p === undefined) return;
        // Past the peer's capacity, or a wire ID still pending on this
        // connection: dropped, as the peer's own request timeout will tell it.
        const full = peerInboundCount(p) >= maxInbound;
        const on = p.connections.get(connection);
        if (on === undefined) return;
        if (full || on.inbound.find((_, i) => i.wire === wire.wire) !== undefined) return;
        const pending: Inbound<Req> = { wire: wire.wire, request: wire.request, pending: false };
        const added = { ...on, inbound: on.inbound.set(inbound, pending) };
        out.state = withPeer(state, peer, withConnection(p, connection, added));
        emits.push({
          kind: "output",
          output: { kind: "p2p.rpc_request_received", peer, inbound, request: wire.request },
        });
        emits.push({
          kind: "effect",
          effect: { kind: "p2p.arm", timer: requestOf(inbound), after: servingTimeout },
        });
        return;
      }
      const p = state.peers.get(peer);
      if (p === undefined) return;
      // Only on the connection the request went on.
      const answered = p.outbound;
      if (
        answered === undefined ||
        answered.connection !== connection ||
        answered.wire !== wire.wire
      ) {
        return;
      }
      out.state = withPeer(state, peer, { ...p, outbound: undefined });
      emits.push({
        kind: "output",
        output: {
          kind: "p2p.rpc_response_received",
          peer,
          id: answered.id,
          correlation: answered.correlation,
          request: answered.request,
          response: wire.response,
        },
      });
      return;
    }
    case "p2p.closed":
    case "p2p.send_failed": {
      const { peer, connection } = event;
      const p = state.peers.get(peer);
      if (p === undefined) return;
      const ending: Ending =
        event.kind === "p2p.closed" ? closedByTransport : { kind: "failed", sent: event.sent };
      out.state = withPeer(state, peer, dropConnection(emits, peer, p, connection, ending));
      return;
    }
  }
}

function timerReduce<Req, Resp>(ctx: Scope<Req>, out: Reduced<Req, Resp>, timer: RequestId): void {
  const state = ctx.state;
  for (const [peer, p] of state.peers) {
    const timedOut = p.outbound;
    if (timedOut !== undefined && requestOf(timedOut.id).equals(timer)) {
      out.emits.push({
        kind: "output",
        output: {
          kind: "p2p.rpc_timed_out",
          peer,
          id: timedOut.id,
          correlation: timedOut.correlation,
          request: timedOut.request,
        },
      });
      out.state = withPeer(state, peer, { ...p, outbound: undefined });
      return;
    }
    const inbound = allocate("InboundId", timer);
    for (const [connection, c] of p.connections) {
      if (c.inbound.has(inbound)) {
        out.emits.push({
          kind: "output",
          output: { kind: "p2p.rpc_request_expired", peer, inbound },
        });
        const left = { ...c, inbound: c.inbound.delete(inbound) };
        out.state = withPeer(state, peer, withConnection(p, connection, left));
        return;
      }
    }
  }
}

/** The component and its message descriptors, for one choice of request and response types. */
export interface P2p<Req, Resp> {
  readonly component: Component<
    P2pState<Req>,
    P2pServices<Req, Resp>,
    P2pAction<Req, Resp>,
    P2pEffect<Req, Resp>,
    P2pOutput<Req, Resp>
  >;
  /** The transport's callbacks, sent to P2P's mount. */
  readonly transportEvent: Message<TransportEvent<Req, Resp>>;
  readonly actions: Message<P2pAction<Req, Resp>>;
  readonly effects: Message<P2pEffect<Req, Resp>>;
  readonly outputs: Message<P2pOutput<Req, Resp>>;
}

/**
 * The P2P component, for requests `Req` and responses `Resp`. Each call
 * makes new message descriptors, so two instantiations are two types, as
 * Rust's generic parameters and OCaml's functor make them.
 */
export function makeP2p<Req, Resp>(): P2p<Req, Resp> {
  const transportEvent = message<TransportEvent<Req, Resp>>("p2p.transport");
  // Its kind is the inner Intent's or callback's, as the other ports log it.
  const actions = message<P2pAction<Req, Resp>>("p2p.action", { kind: (action) => action.kind() });
  const effects = message<P2pEffect<Req, Resp>>("p2p.effect");
  const outputs = message<P2pOutput<Req, Resp>>("p2p.output");
  const p2p = component<P2pState<Req>, P2pServices<Req, Resp>>()({
    name: "p2p",
    actions,
    effects,
    outputs,
    isEnabled: (state, action) => isEnabled(state, action),
    reduce(ctx, action) {
      const out: Reduced<Req, Resp> = { state: ctx.state, emits: [] };
      const inner = innerOf(action);
      switch (inner.kind) {
        case "intent":
          intentReduce(ctx, out, inner.intent);
          break;
        case "transport":
          transportReduce(ctx, out, inner.event);
          break;
        case "timer":
          timerReduce(ctx, out, inner.request);
          break;
      }
      // State first, then the emissions in order, as the kernel requires.
      if (out.state !== ctx.state) ctx.set(out.state);
      for (const e of out.emits) {
        if (e.kind === "output") ctx.emitOutput(e.output);
        else ctx.emitEffect(e.effect);
      }
    },
    handle(ctx, effect) {
      const { transport, timer } = ctx.service;
      switch (effect.kind) {
        case "p2p.dial":
          transport.dial(effect.peer, effect.dial);
          break;
        case "p2p.send":
          transport.send(effect.peer, effect.connection, effect.message);
          break;
        case "p2p.close":
          transport.close(effect.peer, effect.connection);
          break;
        case "p2p.arm":
          timer.after(effect.after, ctx.reply(timerFired), effect.timer);
          break;
      }
    },
    register(r) {
      r.event(transportEvent, (event, port) => {
        port.emitAction(makeAction({ kind: "transport", event }));
      });
      r.event(timerFired, (fired, port) => {
        port.emitAction(makeAction({ kind: "timer", request: fired.request }));
      });
    },
  });
  return { component: p2p, transportEvent, actions, effects, outputs };
}

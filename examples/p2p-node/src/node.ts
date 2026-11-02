// A node mounting the reusable p2p component under its root, and owning what
// the component must not know: its policy, the routes of its outbound
// requests, the reply tokens of the inbound ones it answers later, and two
// consumers standing in for its subsystems. The Rust port's
// examples/p2p-node/src/lib.rs.
//
// - Policy applies to Intents only: a guard on P2P's binding refuses a
//   fetch while fetching is off and an answer while serving is off, and
//   lets every internal transition through (timeouts, transport callbacks,
//   cleanup). The node sends Intents inline, and a refusal, by its policy or
//   by P2P, answers the consumer at once.
// - Routes are keyed by the correlation the node owns, registered from
//   `p2p.rpc_request_started` and resolved only when all four identities
//   match.
// - Reply tokens carry an inbound request's exact identity through the
//   asynchronous work of answering it.
// - Fetching asks a peer for a key's value; serving answers a peer's fetch,
//   at once for small keys, through the `Server` Service for the others,
//   which may never answer.

import {
  bugCondition,
  type Ctx,
  child,
  component,
  Debug,
  field,
  message,
  naturalOrder,
  type Reply,
  SortedMap,
  SortedSet,
} from "causet";
import {
  Allocated,
  type Correlation,
  correlation as correlationOf,
  emptyP2pState,
  holds,
  type InboundId,
  type Intent,
  makeP2p,
  outbound,
  P2pAction,
  type P2pOutput,
  type P2pServices,
  type P2pState,
  type PeerId,
  invariants as p2pInvariants,
  type RpcId,
} from "p2p";

/** A fetch: the value of `key`, under the requester's `tag`. */
export interface Req {
  readonly key: number;
  readonly tag: number;
}

/** A served value, naming the request it answers. */
export interface Resp {
  readonly tag: number;
  readonly key: number;
  readonly value: number;
}

/** What `server` answers to `request`. */
export function respOf(server: PeerId, request: Req): Resp {
  return { tag: request.tag, key: request.key, value: request.key * 1_000 + server };
}

function sameReq(a: Req, b: Req): boolean {
  return a.key === b.key && a.tag === b.tag;
}

/** Whether two answers are the same. */
export function sameResp(a: Resp | undefined, b: Resp | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.tag === b.tag && a.key === b.key && a.value === b.value;
}

/** The P2P component for the node's requests and responses. */
export const nodeP2p = makeP2p<Req, Resp>();
export type NodeP2p = typeof nodeP2p.component;

/** Keys below this are answered at once; the others through the Server. */
export const servedAtOnceBelow = 10;

export interface Policy {
  readonly fetch: boolean;
  readonly serve: boolean;
}

/** How a fetch ended. */
export type Outcome =
  | { readonly kind: "answered"; readonly response: Resp | undefined }
  | { readonly kind: "timed_out" }
  | { readonly kind: "aborted" }
  | { readonly kind: "failed" }
  | { readonly kind: "refused" };

/** A fetch offered: what it asked, and how it ended (`undefined` while P2P has its request out). */
export interface Fetch {
  readonly peer: PeerId;
  readonly key: number;
  readonly outcome: Outcome | undefined;
}

/** Where an outbound request's ending goes: all four identities must match. */
export interface Route {
  readonly peer: PeerId;
  readonly id: RpcId;
  readonly request: Req;
}

function sameRoute(a: Route, b: Route): boolean {
  return a.peer === b.peer && a.id.equals(b.id) && sameReq(a.request, b.request);
}

/** The exact address of an inbound request being answered. */
export interface ReplyToken {
  readonly peer: PeerId;
  readonly inbound: InboundId;
}

/** Orders reply tokens by peer, then by request. */
export function compareTokens(a: ReplyToken, b: ReplyToken): number {
  return naturalOrder(a.peer, b.peer) || Allocated.compare(a.inbound, b.inbound);
}

/** What a node sent, keyed by requester and tag. */
export type ServedKey = readonly [requester: PeerId, tag: number];

function compareServed(a: ServedKey, b: ServedKey): number {
  return naturalOrder(a[0], b[0]) || naturalOrder(a[1], b[1]);
}

export interface NodeState {
  readonly id: PeerId;
  readonly p2p: P2pState<Req>;
  readonly policy: Policy;
  readonly routes: SortedMap<Correlation, Route>;
  /** Every fetch offered, by its correlation. */
  readonly fetches: SortedMap<Correlation, Fetch>;
  readonly tokens: SortedSet<ReplyToken>;
  /** What this node sent, by requester and tag. */
  readonly served: SortedMap<ServedKey, Resp>;
  readonly nextCorrelation: number;
}

/** A node that has done nothing yet. */
export function nodeState(id: PeerId): NodeState {
  return {
    id,
    p2p: emptyP2pState(),
    policy: { fetch: true, serve: true },
    routes: SortedMap.empty(),
    fetches: SortedMap.empty(),
    tokens: SortedSet.empty(compareTokens),
    served: SortedMap.empty(compareServed),
    nextCorrelation: 0,
  };
}

/**
 * P2P's invariants, and that the node's routes and reply tokens agree with
 * what P2P holds. What is wrong, if anything.
 */
export function invariants(state: NodeState): string | undefined {
  const wrong = p2pInvariants(state.p2p);
  if (wrong !== undefined) return wrong;
  let outstanding = SortedMap.empty<Correlation, Route>();
  for (const [peer, o] of outbound(state.p2p)) {
    outstanding = outstanding.set(o.correlation, { peer, id: o.id, request: o.request });
  }
  if (!outstanding.equals(state.routes, sameRoute)) {
    return `routes ${debug(state.routes)} do not match the requests out ${debug(outstanding)}`;
  }
  for (const [correlation, fetch] of state.fetches) {
    if ((fetch.outcome === undefined) !== state.routes.has(correlation)) {
      return `Correlation(${correlation}) is ${debug(fetch)}, its route says otherwise`;
    }
  }
  for (const token of state.tokens) {
    if (!holds(state.p2p, token.peer, token.inbound)) {
      return `${debug(token)} names no inbound request P2P holds`;
    }
  }
  return undefined;
}

function debug(value: unknown): string {
  return Debug.debugValue(value);
}

// ---------------------------------------------------------------------------
// Services

/** The Server's answer to a fetch it was asked to serve. */
export interface Served {
  readonly kind: "node.served";
  readonly token: ReplyToken;
  readonly response: Resp | undefined;
}

export const served = message<Served>("node.served");

/** Answers a fetch asynchronously, or never. */
export interface Server {
  serve(token: ReplyToken, request: Req, reply: Reply<Served>): void;
}

export interface NodeServices {
  readonly p2p: P2pServices<Req, Resp>;
  readonly server: Server;
}

// ---------------------------------------------------------------------------
// The root

export type NodeAction =
  | { readonly kind: "node.connect"; readonly peer: PeerId }
  | { readonly kind: "node.disconnect"; readonly peer: PeerId }
  /** A consumer offers a fetch. */
  | { readonly kind: "node.fetch"; readonly peer: PeerId; readonly key: number }
  | { readonly kind: "node.set_policy"; readonly policy: Policy }
  /** Lowered from P2P. */
  | { readonly kind: "node.from_p2p"; readonly output: P2pOutput<Req, Resp> }
  | {
      readonly kind: "node.served";
      readonly token: ReplyToken;
      readonly response: Resp | undefined;
    };

export const nodeAction = message<NodeAction>("node.action");

export type NodeEffect = {
  readonly kind: "node.serve";
  readonly token: ReplyToken;
  readonly request: Req;
};

export const nodeEffect = message<NodeEffect>("node.effect");

/** The node's P2P slot. */
export const p2pSlot = child<NodeState>()("p2p", nodeP2p.component);

/**
 * The node's policy over what enters P2P: it refuses only the Intents it
 * forbids, and lets P2P's own transitions through.
 */
function policy(state: NodeState, action: P2pAction<Req, Resp>): boolean {
  switch (action.intent()?.kind) {
    case "p2p.rpc_request":
      return state.policy.fetch;
    case "p2p.rpc_response_pending":
    case "p2p.rpc_respond":
      return state.policy.serve;
    default:
      return true;
  }
}

type NodeCtx = Ctx<NodeState, NodeServices, NodeAction, NodeEffect, never>;

function reduceP2p(ctx: NodeCtx, intent: Intent<Req, Resp>): "reduced" | "refused" {
  return ctx.reduceChild(p2pSlot, P2pAction.of(intent));
}

/** Answers an inbound request through P2P; what it sent is recorded. */
function respond(ctx: NodeCtx, token: ReplyToken, response: Resp | undefined): void {
  const intent: Intent<Req, Resp> = {
    kind: "p2p.rpc_respond",
    peer: token.peer,
    inbound: token.inbound,
    response,
  };
  if (reduceP2p(ctx, intent) === "reduced" && response !== undefined) {
    ctx.update((s) => ({ ...s, served: s.served.set([token.peer, response.tag], response) }));
  }
}

function end(state: NodeState, correlation: Correlation, outcome: Outcome): NodeState {
  const fetch = state.fetches.get(correlation);
  if (fetch === undefined) return state;
  return { ...state, fetches: state.fetches.set(correlation, { ...fetch, outcome }) };
}

/**
 * An outbound request ended: its route, matched on all four identities,
 * says which fetch.
 */
function ended(
  ctx: NodeCtx,
  ending: {
    readonly peer: PeerId;
    readonly id: RpcId;
    readonly correlation: Correlation;
    readonly request: Req;
  },
  outcome: Outcome,
): void {
  const state = ctx.state;
  const route = state.routes.get(ending.correlation);
  if (route === undefined || !sameRoute(route, ending)) {
    bugCondition("an ending without its exact route", [["peer", ending.peer]]);
    return;
  }
  const left = { ...state, routes: state.routes.delete(ending.correlation) };
  ctx.set(end(left, ending.correlation, outcome));
}

function fromP2p(ctx: NodeCtx, output: P2pOutput<Req, Resp>): void {
  const state = ctx.state;
  switch (output.kind) {
    case "p2p.peer_ready":
      return;
    case "p2p.peer_disconnected": {
      const { peer } = output;
      let after: NodeState = { ...state, tokens: state.tokens.filter((t) => t.peer !== peer) };
      // Its request was aborted first: no route is left for it.
      for (const [correlation, route] of state.routes) {
        if (route.peer !== peer) continue;
        bugCondition("a route outlived its peer's disconnection", [["peer", peer]]);
        after = end({ ...after, routes: after.routes.delete(correlation) }, correlation, {
          kind: "aborted",
        });
      }
      ctx.set(after);
      return;
    }
    case "p2p.rpc_request_started": {
      const { peer, id, correlation, request } = output;
      const fetch = state.fetches.get(correlation);
      if (fetch === undefined || fetch.outcome !== undefined) {
        bugCondition("a request started for no fetch", [["peer", peer]]);
        return;
      }
      ctx.set({ ...state, routes: state.routes.set(correlation, { peer, id, request }) });
      return;
    }
    case "p2p.rpc_response_received":
      ended(ctx, output, { kind: "answered", response: output.response });
      return;
    case "p2p.rpc_timed_out":
      ended(ctx, output, { kind: "timed_out" });
      return;
    case "p2p.rpc_request_aborted":
      ended(ctx, output, { kind: "aborted" });
      return;
    case "p2p.rpc_failed":
      ended(ctx, output, { kind: "failed" });
      return;
    case "p2p.rpc_request_received": {
      const { peer, inbound, request } = output;
      const token: ReplyToken = { peer, inbound };
      if (request.key < servedAtOnceBelow) {
        respond(ctx, token, respOf(state.id, request));
        return;
      }
      if (reduceP2p(ctx, { kind: "p2p.rpc_response_pending", peer, inbound }) === "refused") return;
      ctx.update((s) => ({ ...s, tokens: s.tokens.add(token) }));
      ctx.emitEffect({ kind: "node.serve", token, request });
      return;
    }
    // Expired, or its connection went: an answer to it is inert.
    case "p2p.rpc_request_expired":
    case "p2p.rpc_request_dropped": {
      const token: ReplyToken = { peer: output.peer, inbound: output.inbound };
      ctx.set({ ...state, tokens: state.tokens.delete(token) });
      return;
    }
  }
}

/** The node: P2P mounted at `/p2p`, its policy, routes, tokens and consumers. */
export const node = component<NodeState, NodeServices>()({
  name: "node",
  actions: nodeAction,
  effects: nodeEffect,
  reduce(ctx, action) {
    switch (action.kind) {
      case "node.connect":
        reduceP2p(ctx, { kind: "p2p.dial", peer: action.peer });
        return;
      case "node.disconnect":
        reduceP2p(ctx, { kind: "p2p.disconnect", peer: action.peer });
        return;
      case "node.set_policy":
        ctx.update((s) => ({ ...s, policy: action.policy }));
        return;
      case "node.fetch": {
        const { peer, key } = action;
        const state = ctx.state;
        const correlation = correlationOf(state.nextCorrelation);
        ctx.set({
          ...state,
          nextCorrelation: state.nextCorrelation + 1,
          fetches: state.fetches.set(correlation, { peer, key, outcome: undefined }),
        });
        const request: Req = { key, tag: correlation };
        // Refused by the node's policy or by P2P: nothing ran, and the
        // consumer is answered now.
        if (reduceP2p(ctx, { kind: "p2p.rpc_request", peer, correlation, request }) === "refused") {
          ctx.update((s) => end(s, correlation, { kind: "refused" }));
        }
        return;
      }
      case "node.from_p2p":
        fromP2p(ctx, action.output);
        return;
      case "node.served": {
        const state = ctx.state;
        if (!state.tokens.has(action.token)) return;
        ctx.set({ ...state, tokens: state.tokens.delete(action.token) });
        respond(ctx, action.token, action.response);
        return;
      }
    }
  },
  handle(ctx, effect) {
    ctx.service.server.serve(effect.token, effect.request, ctx.reply(served));
  },
  register(r) {
    r.child(p2pSlot, {
      lens: field("p2p"),
      service: (services) => services.p2p,
      guard: policy,
      onOutput: (output, port) => port.emitAction({ kind: "node.from_p2p", output }),
    });
    r.event(served, (event, port) => {
      port.emitAction({ kind: "node.served", token: event.token, response: event.response });
    });
  },
});

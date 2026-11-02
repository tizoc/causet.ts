// The network layer: which full peers are connected and which ledger root
// each serves, and the requests sent to them. It gives each request the
// network's own ID, routes the answer back by it, times requests out, and
// reports a disconnect. What a request is for travels with it as an opaque
// correlation; the transport is a Service, and the link events (connected,
// announced, disconnected) arrive from it as Events.

import {
  component,
  RequestId as Id,
  message,
  type Reply,
  type RequestId,
  timerFired,
} from "causet";
import type { Root } from "./domain.ts";
import type { PeerAnswer, ProbeRequest } from "./ledger.ts";
import type { NodeServices } from "./node.ts";

/** A full peer. */
export type PeerId = number;

/**
 * What a request is for, as its sender knows it. Peers carries it back with
 * every report on the request, and never reads it.
 */
export type Correlation = RequestId;

/** How long a request waits for its answer: 5 s, in nanoseconds. */
export const REQUEST_TIMEOUT = 5_000_000_000;

export interface Connection {
  /** The ledger root the peer last announced. */
  readonly root: Root;
  /** When it connected, in connection order: older first. */
  readonly since: number;
}

export interface Outstanding {
  readonly requestId: RequestId;
  readonly peer: PeerId;
  readonly correlation: Correlation;
}

/** A request ID as a `Map` key. */
export const requestKey = (id: RequestId): string => id.toString();

/** Request IDs in the order they were made. */
export const byRequest = <T extends { readonly requestId: RequestId }>(a: T, b: T): number =>
  Id.compare(a.requestId, b.requestId);

export interface PeersState {
  readonly connected: ReadonlyMap<PeerId, Connection>;
  /** The requests sent and not yet answered, by the network's request ID (`requestKey`). */
  readonly outstanding: ReadonlyMap<string, Outstanding>;
  readonly nextSince: number;
}

export function emptyPeers(): PeersState {
  return { connected: new Map(), outstanding: new Map(), nextSince: 0 };
}

/** The connected peers serving `root`, longest connected first. */
export function serving(state: PeersState, root: Root): PeerId[] {
  return [...state.connected]
    .filter(([, connection]) => connection.root === root)
    .sort(([pa, a], [pb, b]) => a.since - b.since || pa - pb)
    .map(([peer]) => peer);
}

/** Every outstanding request is to a connected peer; what is wrong when one is not. */
export function peersInvariants(state: PeersState): string | undefined {
  for (const outstanding of [...state.outstanding.values()].sort(byRequest)) {
    if (!state.connected.has(outstanding.peer)) {
      return `request ${outstanding.requestId.toString()} is outstanding to PeerId(${outstanding.peer}), which is not connected`;
    }
  }
  return undefined;
}

/** Why a request failed. */
export type PeerError = "timeout" | "disconnected";

// ---------------------------------------------------------------------------
// The transport

/** A link changed: from the transport, unasked. */
export type LinkEvent =
  | { readonly kind: "peers.connected"; readonly peer: PeerId; readonly root: Root }
  | { readonly kind: "peers.announced"; readonly peer: PeerId; readonly root: Root }
  | { readonly kind: "peers.disconnected"; readonly peer: PeerId };

export const linkEvent = message<LinkEvent>("peers.link");

/**
 * A peer's answer, through the Reply its request was sent with: the
 * connection it came on, and the request it says it answers.
 */
export interface WireAnswer {
  readonly kind: "peers.answer";
  readonly peer: PeerId;
  readonly requestId: RequestId;
  readonly answer: PeerAnswer;
}

export const wireAnswer = message<WireAnswer>("peers.answer");

export interface Wire {
  send(peer: PeerId, requestId: RequestId, request: ProbeRequest, reply: Reply<WireAnswer>): void;
}

// ---------------------------------------------------------------------------
// The component

export type PeersAction =
  | { readonly kind: "peers.connected"; readonly peer: PeerId; readonly root: Root }
  | { readonly kind: "peers.announced"; readonly peer: PeerId; readonly root: Root }
  | { readonly kind: "peers.disconnected"; readonly peer: PeerId }
  | {
      readonly kind: "peers.request";
      readonly peer: PeerId;
      readonly correlation: Correlation;
      readonly request: ProbeRequest;
    }
  | {
      readonly kind: "peers.answered";
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly answer: PeerAnswer;
    }
  | { readonly kind: "peers.timed_out"; readonly requestId: RequestId };

export const peersAction = message<PeersAction>("peers.action");

export type PeersEffect =
  | {
      readonly kind: "peers.send";
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly request: ProbeRequest;
    }
  | { readonly kind: "peers.arm"; readonly requestId: RequestId };

export const peersEffect = message<PeersEffect>("peers.effect");

export type PeersOutput =
  /** The request is on its way, under `requestId`. */
  | {
      readonly kind: "peers.started";
      readonly correlation: Correlation;
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly request: ProbeRequest;
    }
  | {
      readonly kind: "peers.answered";
      readonly correlation: Correlation;
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly answer: PeerAnswer;
    }
  | {
      readonly kind: "peers.failed";
      readonly correlation: Correlation;
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly error: PeerError;
    }
  /** The peer cannot take a request: it is not connected. */
  | { readonly kind: "peers.refused"; readonly correlation: Correlation; readonly peer: PeerId }
  /** The peer disconnected; its outstanding requests have failed first. */
  | { readonly kind: "peers.gone"; readonly peer: PeerId };

export const peersOutput = message<PeersOutput>("peers.output");

export const peers = component<PeersState, NodeServices>()({
  name: "peers",
  actions: peersAction,
  effects: peersEffect,
  outputs: peersOutput,
  reduce(ctx, action) {
    const state = ctx.state;
    switch (action.kind) {
      case "peers.connected": {
        const connected = new Map(state.connected);
        connected.set(action.peer, { root: action.root, since: state.nextSince });
        ctx.set({ ...state, connected, nextSince: state.nextSince + 1 });
        return;
      }
      case "peers.announced": {
        const connection = state.connected.get(action.peer);
        if (connection === undefined) return;
        const connected = new Map(state.connected);
        connected.set(action.peer, { ...connection, root: action.root });
        ctx.set({ ...state, connected });
        return;
      }
      case "peers.disconnected": {
        const peer = action.peer;
        if (!state.connected.has(peer)) return;
        const connected = new Map(state.connected);
        connected.delete(peer);
        const outstanding = new Map(state.outstanding);
        const failed = [...state.outstanding.values()]
          .filter((o) => o.peer === peer)
          .sort(byRequest);
        for (const o of failed) outstanding.delete(requestKey(o.requestId));
        ctx.set({ ...state, connected, outstanding });
        for (const o of failed) {
          ctx.emitOutput({
            kind: "peers.failed",
            correlation: o.correlation,
            peer,
            requestId: o.requestId,
            error: "disconnected",
          });
        }
        ctx.emitOutput({ kind: "peers.gone", peer });
        return;
      }
      case "peers.request": {
        const { peer, correlation, request } = action;
        if (!state.connected.has(peer)) {
          ctx.emitOutput({ kind: "peers.refused", correlation, peer });
          return;
        }
        const requestId = ctx.newRequest();
        const outstanding = new Map(state.outstanding);
        outstanding.set(requestKey(requestId), { requestId, peer, correlation });
        ctx.set({ ...state, outstanding });
        ctx.emitOutput({ kind: "peers.started", correlation, peer, requestId, request });
        ctx.emitEffect({ kind: "peers.send", peer, requestId, request });
        ctx.emitEffect({ kind: "peers.arm", requestId });
        return;
      }
      // An answer, or a timeout, for a request no longer outstanding
      // (answered, timed out, its peer gone) is dropped here, and so is an
      // answer from another peer than the one asked: what reaches the sender
      // is about its current request.
      case "peers.answered": {
        const { peer, requestId, answer } = action;
        const key = requestKey(requestId);
        const outstanding = state.outstanding.get(key);
        if (outstanding === undefined || outstanding.peer !== peer) return;
        const rest = new Map(state.outstanding);
        rest.delete(key);
        ctx.set({ ...state, outstanding: rest });
        ctx.emitOutput({
          kind: "peers.answered",
          correlation: outstanding.correlation,
          peer,
          requestId,
          answer,
        });
        return;
      }
      case "peers.timed_out": {
        const key = requestKey(action.requestId);
        const outstanding = state.outstanding.get(key);
        if (outstanding === undefined) return;
        const rest = new Map(state.outstanding);
        rest.delete(key);
        ctx.set({ ...state, outstanding: rest });
        ctx.emitOutput({
          kind: "peers.failed",
          correlation: outstanding.correlation,
          peer: outstanding.peer,
          requestId: action.requestId,
          error: "timeout",
        });
        return;
      }
    }
  },
  handle(ctx, effect) {
    switch (effect.kind) {
      case "peers.send":
        ctx.service.wire.send(effect.peer, effect.requestId, effect.request, ctx.reply(wireAnswer));
        return;
      case "peers.arm":
        ctx.service.timer.after(REQUEST_TIMEOUT, ctx.reply(timerFired), effect.requestId);
        return;
    }
  },
  register(r) {
    r.event(linkEvent, (event, port) => port.emitAction(event));
    r.event(wireAnswer, (event, port) =>
      port.emitAction({
        kind: "peers.answered",
        peer: event.peer,
        requestId: event.requestId,
        answer: event.answer,
      }),
    );
    r.event(timerFired, (fired, port) =>
      port.emitAction({ kind: "peers.timed_out", requestId: fired.request }),
    );
  },
});

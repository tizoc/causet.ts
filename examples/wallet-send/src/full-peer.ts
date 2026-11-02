// A full peer: a node of its own, holding the whole ledger at the last few
// roots it caught up to, and answering probes for leaves with their proofs.
// A faulty peer is the same machine with a fault: it lies in one way on
// every answer, or stays silent.

import { component, message, type RequestId } from "causet";
import { baseUtxo, type Root } from "./domain.ts";
import type { Ledger, PeerAnswer, ProbeRequest, ProvedItem } from "./ledger.ts";
import { type PeerId, requestKey } from "./peers.ts";

/** How many recent roots a peer serves. */
export const KEPT_ROOTS = 3;

/**
 * How a peer answers: `honest`; `alter_item` (one item's UTXO is altered,
 * its proof for the original); `drop_item` (one item is left out);
 * `duplicate_item` (one item is answered twice); `extra_item` (a leaf nobody
 * asked for is added, with a valid proof); `other_root` (the answer is for
 * the peer's newest root, whatever was asked); `silent` (no answer).
 */
export type Fault =
  | "honest"
  | "alter_item"
  | "drop_item"
  | "duplicate_item"
  | "extra_item"
  | "other_root"
  | "silent";

/** A request the peer answered: the light node's request ID, and the request. */
export interface AnsweredProbe {
  readonly requestId: RequestId;
  readonly request: ProbeRequest;
}

export interface FullPeerState {
  readonly id: PeerId;
  readonly fault: Fault;
  /** The ledgers it serves, oldest first. */
  readonly ledgers: ReadonlyArray<readonly [Root, Ledger]>;
  /** Every request it answered, by the light node's request ID (`requestKey`). */
  readonly answered: ReadonlyMap<string, AnsweredProbe>;
}

export function fullPeerState(id: PeerId, fault: Fault): FullPeerState {
  return { id, fault, ledgers: [], answered: new Map() };
}

export function newestRoot(state: FullPeerState): Root | undefined {
  return state.ledgers.at(-1)?.[0];
}

function ledgerAt(state: FullPeerState, root: Root): Ledger | undefined {
  return state.ledgers.find(([at]) => at === root)?.[1];
}

/** A probe from the light node, through the network. */
export interface Incoming {
  readonly kind: "peer.incoming";
  readonly requestId: RequestId;
  readonly request: ProbeRequest;
}

export const incoming = message<Incoming>("peer.incoming");

export interface PeerWire {
  answer(peer: PeerId, requestId: RequestId, answer: PeerAnswer): void;
  announce(peer: PeerId, root: Root): void;
}

export interface PeerServices {
  readonly wire: PeerWire;
}

export type FullPeerAction =
  /** The peer caught up to a new block's ledger. */
  | { readonly kind: "peer.caught_up"; readonly ledger: Ledger }
  | { readonly kind: "peer.probe"; readonly requestId: RequestId; readonly request: ProbeRequest };

export const fullPeerAction = message<FullPeerAction>("peer.action");

export type FullPeerEffect =
  | { readonly kind: "peer.answer"; readonly requestId: RequestId; readonly answer: PeerAnswer }
  | { readonly kind: "peer.announce"; readonly root: Root };

export const fullPeerEffect = message<FullPeerEffect>("peer.effect");

export const fullPeer = component<FullPeerState, PeerServices>()({
  name: "full_peer",
  actions: fullPeerAction,
  effects: fullPeerEffect,
  reduce(ctx, action) {
    const state = ctx.state;
    switch (action.kind) {
      case "peer.caught_up": {
        const root = action.ledger.root();
        if (newestRoot(state) === root) return;
        const ledgers = [...state.ledgers, [root, action.ledger] as const];
        if (ledgers.length > KEPT_ROOTS) ledgers.shift();
        ctx.set({ ...state, ledgers });
        ctx.emitEffect({ kind: "peer.announce", root });
        return;
      }
      case "peer.probe": {
        if (state.fault === "silent") return;
        const answered = new Map(state.answered);
        answered.set(requestKey(action.requestId), {
          requestId: action.requestId,
          request: action.request,
        });
        ctx.set({ ...state, answered });
        ctx.emitEffect({
          kind: "peer.answer",
          requestId: action.requestId,
          answer: answer(state, action.request),
        });
        return;
      }
    }
  },
  handle(ctx, effect) {
    const peer = ctx.state?.id;
    if (peer === undefined) return;
    switch (effect.kind) {
      case "peer.answer":
        ctx.service.wire.answer(peer, effect.requestId, effect.answer);
        return;
      case "peer.announce":
        ctx.service.wire.announce(peer, effect.root);
        return;
    }
  },
  register(r) {
    r.event(incoming, (event, port) =>
      port.emitAction({ kind: "peer.probe", requestId: event.requestId, request: event.request }),
    );
  },
});

/** The peer's answer, with its fault applied. */
function answer(state: FullPeerState, request: ProbeRequest): PeerAnswer {
  let root = request.root;
  if (state.fault === "other_root") {
    const newest = newestRoot(state);
    if (newest === undefined) return { kind: "unavailable" };
    root = newest;
  }
  const ledger = ledgerAt(state, root);
  if (ledger === undefined) return { kind: "unavailable" };
  const item = (index: number): ProvedItem => ({
    index,
    utxo: ledger.get(index),
    proof: ledger.prove(index),
  });
  const items = request.items.map((i) => item(i.index));
  switch (state.fault) {
    case "alter_item": {
      const first = items[0];
      if (first !== undefined) {
        const utxo = first.utxo ?? baseUtxo(0, 1, 0);
        items[0] = { ...first, utxo: { ...utxo, amount: utxo.amount + 1_000 } };
      }
      break;
    }
    case "drop_item":
      items.pop();
      break;
    case "duplicate_item": {
      const first = items[0];
      if (first !== undefined) items.push(first);
      break;
    }
    case "extra_item": {
      const asked = (index: number) => request.items.some((i) => i.index === index);
      const extra = ledger.indexes().find((index) => !asked(index));
      if (extra !== undefined) items.push(item(extra));
      break;
    }
    case "honest":
    case "other_root":
    case "silent":
      break;
  }
  return { kind: "data", response: { root, items } };
}

// The light node's world, simulated: the chain, the network between the
// light node and its full peers, and the light node's Services (the UTXO
// database over what hydration stored, the prover, the verifier, the two
// stores). Everything answers after seeded delays, on the scenario's clock.
//
// The network keeps each link's messages in order of their links' events,
// loses some messages and delays others past the request timeout, and drops
// what was in flight on a link that went down.
//
// Every draw is the Rust port's, in the same order and with the same bounds,
// so a run makes the same world on every port whose world seeds alike.

import {
  type ManualClock,
  type Mount,
  type Reply,
  type RequestId,
  type Sink,
  Timer,
  type Timestamp,
} from "causet";
import type { TimerControl } from "causet/hosting";
import { InFlight, type Rng, type World } from "causet/test";
import {
  baseUtxo,
  type Collected,
  type CollectRequest,
  type Commitment,
  commitment,
  type fullPeer,
  incoming,
  type Ledger,
  type LinkEvent,
  linkEvent,
  type NodeServices,
  ownedBy,
  type PeerAnswer,
  type PeerId,
  type PeerWire,
  type ProbeRequest,
  type Proved,
  type ProveRequest,
  type peers,
  type Root,
  type RpcId,
  requestKey,
  type SendResponse,
  type Stored,
  type SubmittedTx,
  type Utxo,
  type VerifyDone,
  verifyResponse,
  type WireAnswer,
} from "../src/index.ts";

export const MS = 1_000_000;

/**
 * A link between the light node and a peer. Its epoch changes whenever it
 * goes down or an end restarts, which drops what was in flight on it.
 */
interface Link {
  up: boolean;
  /** A slow link takes 3 to 7 s each way, around the request timeout. */
  slow: boolean;
  epoch: number;
}

/** A partial-store write: the send and hydration it is for, the root, the proved UTXOs. */
interface PartialWrite {
  readonly rpcId: RpcId;
  readonly query: RequestId;
  readonly root: Root;
  readonly utxos: ReadonlyArray<readonly [number, Utxo]>;
}

type Msg =
  | { readonly kind: "collected"; readonly reply: Reply<Collected>; readonly event: Collected }
  | { readonly kind: "proved"; readonly reply: Reply<Proved>; readonly event: Proved }
  | { readonly kind: "verified"; readonly reply: Reply<VerifyDone>; readonly event: VerifyDone }
  /**
   * A store's acknowledgement, and for the partial store its write, which
   * becomes visible only then.
   */
  | {
      readonly kind: "stored";
      readonly reply: Reply<Stored>;
      readonly event: Stored;
      readonly write: PartialWrite | undefined;
    }
  | {
      readonly kind: "to_peer";
      readonly peer: PeerId;
      readonly epoch: number;
      readonly requestId: RequestId;
      readonly request: ProbeRequest;
    }
  | {
      readonly kind: "to_light";
      readonly peer: PeerId;
      readonly epoch: number;
      readonly reply: Reply<WireAnswer>;
      readonly event: WireAnswer;
    }
  | { readonly kind: "link"; readonly event: LinkEvent };

/** A send and one of its hydrations, as a `Map` key. */
const sendKey = (rpcId: RpcId, query: RequestId): string => `${rpcId} ${requestKey(query)}`;

/** The world, shared by the scenario and every Service that stands in it. */
export class Sim implements World {
  readonly rng: Rng;
  readonly clock: ManualClock;
  /**
   * The UTXO database and the prover sometimes never answer, or answer past
   * the node's deadline; the verifier sometimes never answers.
   */
  readonly lossy: boolean;
  /** Every ledger the chain has had, oldest first. */
  chain: Array<readonly [Root, Ledger]>;
  /** The proved UTXOs hydration stored, by root, then leaf: what the UTXO database reads. */
  readonly partial = new Map<Root, Map<number, Utxo>>();
  /** Partial-store writes in flight, by the send and the hydration they were made for (`sendKey`). */
  readonly writes = new Map<
    string,
    { readonly rpcId: RpcId; readonly query: RequestId; count: number }
  >();
  /** Hydrations the test cancelled, by query: their writes may still land, but no send waits for them. */
  readonly abandoned = new Set<string>();
  /** Store writes that failed, by send and hydration (`sendKey`). */
  readonly failed = new Map<string, { readonly rpcId: RpcId; readonly query: RequestId }>();
  /** What the world saw go wrong. */
  readonly violations: string[] = [];
  readonly links = new Map<PeerId, Link>();
  /** The root each peer last announced. */
  readonly roots = new Map<PeerId, Root>();
  #light: { readonly sink: Sink; readonly peers: Mount<typeof peers> } | undefined;
  readonly #peers = new Map<
    PeerId,
    { readonly sink: Sink; readonly mount: Mount<typeof fullPeer> }
  >();
  /** The light node's requests in flight, by request ID, with the Reply that answers them. */
  readonly #replies = new Map<
    string,
    { readonly peer: PeerId; readonly epoch: number; readonly reply: Reply<WireAnswer> }
  >();
  /** Link events in order on each peer's link. */
  readonly #flight = new InFlight<Msg, PeerId>();
  #nonce = 1_000;
  /** Every answer each RPC got, over every run of the light node. */
  readonly responses = new Map<RpcId, SendResponse[]>();
  /** The transactions the prover made, by hash. */
  readonly proved = new Map<number, SubmittedTx>();

  constructor(rng: Rng, clock: ManualClock, lossy: boolean, genesis: Ledger) {
    this.rng = rng;
    this.clock = clock;
    this.lossy = lossy;
    this.chain = [[genesis.root(), genesis]];
  }

  freshNonce(): number {
    this.#nonce++;
    return this.#nonce;
  }

  newest(): readonly [Root, Ledger] {
    const newest = this.chain.at(-1);
    if (newest === undefined) throw new Error("a genesis ledger");
    return newest;
  }

  ledgerAt(root: Root): Ledger | undefined {
    for (let i = this.chain.length - 1; i >= 0; i--) {
      const [at, ledger] = this.chain[i] as readonly [Root, Ledger];
      if (at === root) return ledger;
    }
    return undefined;
  }

  /** A local Service's answer, 1 to 20 ms from now. */
  #answerLater(msg: Msg): void {
    const at = this.clock.now() + MS + this.rng.below(20) * MS;
    this.#flight.sendAt(at, msg);
  }

  /** A store's acknowledgement: one in four from a busy disk, 100 to 300 ms from now. */
  #storeLater(msg: Msg): void {
    const busy = this.rng.chance(1, 4) ? 100 * MS + this.rng.below(200) * MS : 0;
    const at = this.clock.now() + MS + this.rng.below(20) * MS + busy;
    this.#flight.sendAt(at, msg);
  }

  /** A lossy Service's answer: one in ten lost, one in ten past the node's deadline. */
  #answerLossy(msg: Msg): void {
    if (this.lossy && this.rng.chance(1, 10)) return;
    const late = this.lossy && this.rng.chance(1, 10) ? 40_000 * MS : 0;
    const at = this.clock.now() + MS + this.rng.below(20) * MS + late;
    this.#flight.sendAt(at, msg);
  }

  /**
   * A message on `peer`'s link: one in thirty lost, one in thirty past the
   * request timeout, and on a slow link every one 3 to 7 s late.
   */
  #transmit(peer: PeerId, msg: Msg): void {
    if (this.rng.chance(1, 30)) return;
    let late = 0;
    if (this.links.get(peer)?.slow === true) late = 3_000 * MS + this.rng.below(4_000) * MS;
    else if (this.rng.chance(1, 29)) late = 6_000 * MS;
    const at = this.clock.now() + MS + this.rng.below(20) * MS + late;
    this.#flight.sendAt(at, msg);
  }

  /** A link event, after the link's previous one. */
  #linkEvent(peer: PeerId, event: LinkEvent): void {
    const at = this.clock.now() + MS + this.rng.below(20) * MS;
    this.#flight.sendInOrder(peer, at, { kind: "link", event });
  }

  /** The link goes down, or an end restarted: what was in flight on it is lost. */
  #cut(peer: PeerId): void {
    const link = this.links.get(peer);
    if (link !== undefined) link.epoch++;
    for (const [key, r] of this.#replies) if (r.peer === peer) this.#replies.delete(key);
  }

  #linkUp(peer: PeerId, epoch: number): boolean {
    const link = this.links.get(peer);
    return link?.up === true && link.epoch === epoch;
  }

  #link(peer: PeerId): Link {
    const link = this.links.get(peer);
    if (link === undefined) throw new Error("a link");
    return link;
  }

  /** The light node's Services, its simulated timer on the scenario's clock. */
  lightServices(clock: ManualClock): readonly [NodeServices, TimerControl] {
    const { timer, control } = Timer.simulated(clock);
    const services: NodeServices = {
      db: { collect: (request, reply) => this.#collect(request, reply) },
      prover: { prove: (request, reply) => this.#prove(request, reply) },
      responder: { respond: (rpcId, response) => this.#respond(rpcId, response) },
      wire: {
        send: (peer, requestId, request, reply) => this.#send(peer, requestId, request, reply),
      },
      verifier: {
        verify: (job, peer, requestId, request, response, reply) => {
          const done: VerifyDone = {
            kind: "ledger.verified",
            job,
            peer,
            requestId,
            request,
            result: verifyResponse(request, response),
          };
          // A lossy verifier loses one answer in ten.
          if (this.lossy && this.rng.chance(1, 10)) return;
          this.#answerLater({ kind: "verified", reply, event: done });
        },
      },
      stores: {
        storeCache: (rpcId, query, root, _found, _missing, reply) => {
          const ok = !this.rng.chance(1, 8);
          if (!ok) this.failed.set(sendKey(rpcId, query), { rpcId, query });
          const event: Stored = { kind: "ledger.cache_stored", rpcId, query, root, ok };
          this.#storeLater({ kind: "stored", reply, event, write: undefined });
        },
        storePartial: (rpcId, query, root, utxos, reply) => {
          const ok = !this.rng.chance(1, 8);
          if (!ok) this.failed.set(sendKey(rpcId, query), { rpcId, query });
          const key = sendKey(rpcId, query);
          const writes = this.writes.get(key) ?? { rpcId, query, count: 0 };
          writes.count++;
          this.writes.set(key, writes);
          const event: Stored = { kind: "ledger.partial_stored", rpcId, query, root, ok };
          this.#storeLater({ kind: "stored", reply, event, write: { rpcId, query, root, utxos } });
        },
      },
      timer,
    };
    return [services, control];
  }

  /** A full peer's Service. */
  peerWire(): PeerWire {
    return {
      answer: (peer, requestId, answer) => this.#answer(peer, requestId, answer),
      announce: (peer, root) => {
        this.roots.set(peer, root);
        if (this.links.get(peer)?.up === true) {
          this.#linkEvent(peer, { kind: "peers.announced", peer, root });
        }
      },
    };
  }

  /**
   * The light node is (again) at `sink`: the links' traffic of its previous
   * run is lost, and each link up connects anew.
   */
  lightAt(sink: Sink, peersMount: Mount<typeof peers>): void {
    this.#light = { sink, peers: peersMount };
    for (const peer of [...this.links.keys()].sort((a, b) => a - b)) {
      this.#cut(peer);
      if (this.#link(peer).up) {
        const root = this.roots.get(peer) as Root;
        this.#linkEvent(peer, { kind: "peers.connected", peer, root });
      }
    }
  }

  /** A full peer is (again) at `sink`; a restart cuts its link, which reconnects. */
  peerAt(peer: PeerId, sink: Sink, mount: Mount<typeof fullPeer>): void {
    const restarted = this.#peers.has(peer);
    this.#peers.set(peer, { sink, mount });
    if (!this.links.has(peer)) this.links.set(peer, { up: false, slow: false, epoch: 0 });
    if (restarted && this.#link(peer).up) {
      this.#cut(peer);
      this.#linkEvent(peer, { kind: "peers.disconnected", peer });
      const root = this.roots.get(peer) as Root;
      this.#linkEvent(peer, { kind: "peers.connected", peer, root });
    }
  }

  slow(peer: PeerId): void {
    this.#link(peer).slow = true;
  }

  isUp(peer: PeerId): boolean {
    return this.links.get(peer)?.up === true;
  }

  connect(peer: PeerId): void {
    const root = this.roots.get(peer);
    if (root === undefined) return;
    const link = this.#link(peer);
    if (link.up) return;
    link.up = true;
    this.#linkEvent(peer, { kind: "peers.connected", peer, root });
  }

  disconnect(peer: PeerId): void {
    const link = this.#link(peer);
    if (!link.up) return;
    link.up = false;
    this.#cut(peer);
    this.#linkEvent(peer, { kind: "peers.disconnected", peer });
  }

  nextTime(): Timestamp | undefined {
    return this.#flight.nextTime();
  }

  /**
   * Delivers what is due, as the network and the Services' threads would. An
   * answer for a node that restarted is refused at its old address, and
   * lost.
   */
  advance(now: Timestamp): void {
    for (const msg of this.#flight.due(now)) {
      switch (msg.kind) {
        case "collected":
          msg.reply.trySendAsWorker(msg.event);
          break;
        case "proved":
          msg.reply.trySendAsWorker(msg.event);
          break;
        case "verified":
          msg.reply.trySendAsWorker(msg.event);
          break;
        case "stored": {
          const write = msg.write;
          if (write !== undefined) {
            const key = sendKey(write.rpcId, write.query);
            const writes = this.writes.get(key);
            if (writes === undefined) throw new Error("a write in flight");
            writes.count--;
            if (writes.count === 0) this.writes.delete(key);
            if (msg.event.kind === "ledger.partial_stored" && msg.event.ok) {
              const leaves = this.partial.get(write.root) ?? new Map<number, Utxo>();
              this.partial.set(write.root, leaves);
              for (const [index, utxo] of write.utxos) leaves.set(index, utxo);
            }
          }
          msg.reply.trySendAsWorker(msg.event);
          break;
        }
        case "to_peer":
          if (this.#linkUp(msg.peer, msg.epoch)) {
            const to = this.#peers.get(msg.peer);
            if (to === undefined) throw new Error("a peer");
            to.sink.trySendToAsWorker(to.mount, incoming, {
              kind: "peer.incoming",
              requestId: msg.requestId,
              request: msg.request,
            });
          }
          break;
        case "to_light":
          if (this.#linkUp(msg.peer, msg.epoch)) msg.reply.trySendAsWorker(msg.event);
          break;
        case "link": {
          const light = this.#light;
          if (light === undefined) throw new Error("a light node");
          light.sink.trySendToAsWorker(light.peers, linkEvent, msg.event);
          break;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // The light node's Services

  /**
   * Reads the UTXOs hydration stored at the anchor root. A send whose
   * hydration is still writing must not collect yet: what it reads would
   * miss what that hydration proved.
   */
  #collect(request: CollectRequest, reply: Reply<Collected>): void {
    for (const writes of this.writes.values()) {
      if (writes.rpcId === request.rpcId && !this.abandoned.has(requestKey(writes.query))) {
        this.violations.push(
          `RpcId(${request.rpcId}) collected while its hydration's write was in flight`,
        );
        break;
      }
    }
    const leaves = this.partial.get(request.anchorRoot);
    const owned: Array<readonly [Commitment, Utxo]> = [];
    if (leaves !== undefined) {
      for (const index of [...leaves.keys()].sort((a, b) => a - b)) {
        const utxo = leaves.get(index) as Utxo;
        if (ownedBy(utxo, request.owner)) owned.push([commitment(utxo), utxo]);
      }
    }
    const frontier = owned.length;
    const start = Math.min(request.nextIndex, frontier);
    const take = Math.min(request.maxScanPositions, request.maxMatches, owned.length - start);
    const nextIndex = start + take;
    const event: Collected = {
      kind: "wallet_send.collected",
      request,
      result: {
        ok: true,
        chunk: {
          utxos: owned.slice(start, start + take),
          frontierExclusive: frontier,
          nextIndex,
          complete: nextIndex === frontier,
          scannedPositions: take,
        },
      },
    };
    this.#answerLossy({ kind: "collected", reply, event });
  }

  #prove(request: ProveRequest, reply: Reply<Proved>): void {
    let result: Proved["result"];
    if (this.rng.chance(1, 5)) {
      result = { ok: false, error: "the prover failed" };
    } else {
      // The largest inputs first, until they cover the amount and fee.
      const need = request.req.amount + (request.req.fee ?? 0);
      const inputs: Commitment[] = [];
      let total = 0;
      for (const [c, utxo] of request.availableUtxos) {
        if (total >= need) break;
        inputs.push(c);
        total += utxo.amount;
      }
      const outputs = [baseUtxo(request.req.to, request.req.amount, this.freshNonce())];
      if (total > need) outputs.push(baseUtxo(request.req.from, total - need, this.freshNonce()));
      const tx: SubmittedTx = { hash: this.freshNonce(), inputs, outputs };
      this.proved.set(tx.hash, tx);
      result = { ok: true, tx };
    }
    const event: Proved = {
      kind: "wallet_send.proved",
      requestId: request.requestId,
      rpcId: request.rpcId,
      result,
    };
    this.#answerLossy({ kind: "proved", reply, event });
  }

  /**
   * Records the answer. A send rejected because a store failed must have had
   * a write of its own current hydration fail, not one of a hydration
   * cancelled since.
   */
  #respond(rpcId: RpcId, response: SendResponse): void {
    const storeFailed = response.error?.startsWith("hydration: storing") === true;
    const currentFailed = [...this.failed.values()].some(
      (f) => f.rpcId === rpcId && !this.abandoned.has(requestKey(f.query)),
    );
    if (storeFailed && !currentFailed) {
      this.violations.push(`RpcId(${rpcId}) rejected for another hydration's failed write`);
    }
    const all = this.responses.get(rpcId) ?? [];
    all.push(response);
    this.responses.set(rpcId, all);
  }

  #send(peer: PeerId, requestId: RequestId, request: ProbeRequest, reply: Reply<WireAnswer>): void {
    const link = this.links.get(peer);
    if (link === undefined || !link.up) return;
    const epoch = link.epoch;
    this.#replies.set(requestKey(requestId), { peer, epoch, reply });
    this.#transmit(peer, { kind: "to_peer", peer, epoch, requestId, request });
  }

  // -------------------------------------------------------------------------
  // A full peer's Service

  #answer(peer: PeerId, requestId: RequestId, answer: PeerAnswer): void {
    const key = requestKey(requestId);
    const to = this.#replies.get(key);
    if (to === undefined) return;
    this.#replies.delete(key);
    if (to.peer !== peer || !this.#linkUp(peer, to.epoch)) return;
    const event: WireAnswer = { kind: "peers.answer", peer, requestId, answer };
    this.#transmit(peer, { kind: "to_light", peer, epoch: to.epoch, reply: to.reply, event });
  }
}

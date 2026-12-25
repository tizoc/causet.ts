// A wallet-send node under test, its Services recording what they are asked.

import {
  ManualClock,
  type Mount,
  type Payload,
  payloadAs,
  type Reply,
  type RequestId,
  rootPath,
  Timer,
} from "causet";
import type { Observer } from "causet/observers";
import { Node as Harness } from "causet/test";
import {
  baseUtxo,
  type Collected,
  type CollectRequest,
  type Commitment,
  commitment,
  LEDGER,
  Ledger,
  type NodeServices,
  type NodeState,
  node,
  nodeInvariants,
  nodeState,
  type OwnedUtxosChunk,
  type Owner,
  type PageResult,
  PEERS,
  type PeerId,
  type ProbeRequest,
  type ProbeResponse,
  type Proved,
  type ProveRequest,
  type partialLedgerSync,
  type peers,
  type Root,
  type RpcId,
  type SendRequest,
  type SendResponse,
  type Stored,
  type Utxo,
  type VerifyDone,
  WALLET_SEND,
  type WireAnswer,
  type walletSend,
  walletSendAction,
} from "../src/index.ts";

/** What the Services were asked, in order. */
export type Asked =
  | { readonly kind: "collect"; readonly request: CollectRequest }
  | { readonly kind: "prove"; readonly request: ProveRequest };

/** A recorded request with the route its answer goes back on. */
export interface Held<Req, Ev> {
  readonly request: Req;
  readonly reply: Reply<Ev>;
}

/** A wallet-cache write: `[rpc, query, root, found, missing]`. */
export type CacheWrite = readonly [RpcId, RequestId, Root, readonly number[], readonly number[]];
/** A partial-store write: `[rpc, query, root, proved UTXOs by leaf]`. */
export type PartialWrite = readonly [
  RpcId,
  RequestId,
  Root,
  ReadonlyArray<readonly [number, Utxo]>,
];

export interface VerifyAsk {
  readonly job: RequestId;
  readonly peer: PeerId;
  readonly requestId: RequestId;
  readonly request: ProbeRequest;
  readonly response: ProbeResponse;
}

/** What the Services were asked, and the routes back. */
export class Record {
  readonly asked: Asked[] = [];
  readonly collects: Array<Held<CollectRequest, Collected>> = [];
  readonly proves: Array<Held<ProveRequest, Proved>> = [];
  /** Probes sent to peers: `[peer, request ID, request]`. */
  readonly sends: Array<Held<readonly [PeerId, RequestId, ProbeRequest], WireAnswer>> = [];
  readonly verifies: Array<Held<VerifyAsk, VerifyDone>> = [];
  readonly cacheStores: Array<Held<CacheWrite, Stored>> = [];
  readonly partialStores: Array<Held<PartialWrite, Stored>> = [];
  readonly responses: Array<readonly [RpcId, SendResponse]> = [];
  /** Which RPC each mempool scan was for. */
  readonly scans: RpcId[] = [];

  /** The node's Services, each recording into this record. */
  services(timer: Timer): NodeServices {
    return {
      db: {
        collect: (request, reply) => {
          this.asked.push({ kind: "collect", request });
          this.collects.push({ request, reply });
        },
      },
      prover: {
        prove: (request, reply) => {
          this.asked.push({ kind: "prove", request });
          this.proves.push({ request, reply });
        },
      },
      responder: { respond: (rpcId, response) => this.responses.push([rpcId, response]) },
      wire: {
        send: (peer, requestId, request, reply) =>
          this.sends.push({ request: [peer, requestId, request], reply }),
      },
      verifier: {
        verify: (job, peer, requestId, request, response, reply) =>
          this.verifies.push({ request: { job, peer, requestId, request, response }, reply }),
      },
      stores: {
        storeCache: (rpcId, query, root, found, missing, reply) =>
          this.cacheStores.push({ request: [rpcId, query, root, found, missing], reply }),
        storePartial: (rpcId, query, root, utxos, reply) =>
          this.partialStores.push({ request: [rpcId, query, root, utxos], reply }),
      },
      timer,
    };
  }
}

/** Records the RPC of every mempool scan, read from the Action itself. */
class Scans implements Observer {
  readonly #record: Record;

  constructor(record: Record) {
    this.#record = record;
  }

  actionStart(_: unknown, payload: Payload): void {
    const action = payloadAs(payload, walletSendAction);
    if (action?.kind === "wallet_send.scan_mempool") this.#record.scans.push(action.request.rpcId);
  }
}

export type WalletNode = Harness<NodeState, NodeServices>;

export interface Fixture {
  readonly node: WalletNode;
  readonly mount: Mount<typeof node>;
  readonly wallet: Mount<typeof walletSend>;
  readonly ledger: Mount<typeof partialLedgerSync>;
  readonly peers: Mount<typeof peers>;
  readonly rec: Record;
  /** The node's clock, which its simulated timer runs on. */
  readonly clock: ManualClock;
}

export const TIP = 1n;
export const ROOT = 100n;
export const rpcId: RpcId = 1;
export const secondRpcId: RpcId = 2;
export const owner: Owner = 1;
export const secondOwner: Owner = 2;

export function requestFor(from: Owner): SendRequest {
  return { from, to: from, amount: 10, fee: 0, memo: "" };
}

export function request(): SendRequest {
  return requestFor(owner);
}

/** A node with `rpcId` pending. */
export function stateWithPendingRequest(): NodeState {
  const state = nodeState(TIP, ROOT);
  return { ...state, rpc: new Map([[rpcId, { req: request(), status: "pending" as const }]]) };
}

export function fixture(state: NodeState): Fixture {
  const rec = new Record();
  const clock = new ManualClock(1_000_000_000);
  const { timer, control } = Timer.simulated(clock);
  const harness = Harness.create("node", node, {
    state,
    services: rec.services(timer),
    session: 1,
    clock,
  })
    .withTimer(control)
    .check("wallet send", nodeInvariants);
  harness.store.addObserver(new Scans(rec));
  const root = rootPath(node);
  return {
    node: harness,
    mount: harness.mount(root),
    wallet: harness.mount(root.child(WALLET_SEND)),
    ledger: harness.mount(root.child(LEDGER)),
    peers: harness.mount(root.child(PEERS)),
    rec,
    clock,
  };
}

export function walletUtxoFor(
  o: Owner,
  amount: number,
  nonce: number,
): readonly [Commitment, Utxo] {
  const utxo = baseUtxo(o, amount, nonce);
  return [commitment(utxo), utxo];
}

export function walletUtxo(amount: number, nonce: number): readonly [Commitment, Utxo] {
  return walletUtxoFor(owner, amount, nonce);
}

/** The collect request asked at position `index` of `asked`. */
export function collectRequest(asked: readonly Asked[], index: number): CollectRequest {
  const a = asked[index];
  if (a?.kind !== "collect") throw new Error(`expected a collect at ${index}, got ${a?.kind}`);
  return a.request;
}

/** A persisted page answering `request`. */
export function page(
  request: CollectRequest,
  utxos: ReadonlyArray<readonly [Commitment, Utxo]>,
  frontierExclusive: number,
  nextIndex: number,
  complete: boolean,
): PageResult {
  const chunk: OwnedUtxosChunk = {
    scannedPositions: Math.max(0, nextIndex - request.nextIndex),
    utxos,
    frontierExclusive,
    nextIndex,
    complete,
  };
  return { ok: true, chunk };
}

/** A ledger at `ROOT`'s place: the owner's UTXOs of `amounts`, at leaves 0, 1, ... */
export function ledgerOf(amounts: readonly number[]): Ledger {
  return new Ledger(
    amounts.map((amount, index) => [index, baseUtxo(owner, amount, index)] as const),
  );
}

/** The chain moves to `ledger`'s root. */
export function tip(f: Fixture, ledger: Ledger): void {
  const root = ledger.root();
  f.node.dispatch(f.mount, { kind: "node.new_tip", tip: root, root });
}

/** The wallet learns of every UTXO of `ledger`, and is seeded. */
export function learn(f: Fixture, ledger: Ledger): void {
  const entries = ledger
    .owned(owner)
    .map(([index, utxo]) => [index, commitment(utxo), utxo.amount] as const);
  f.node.dispatch(f.ledger, { kind: "ledger.wallet_seen", owner, entries });
  f.node.dispatch(f.ledger, { kind: "ledger.seeded" });
}

/** `peer` connects, serving `root`. */
export function connect(f: Fixture, peer: PeerId, root: Root): void {
  f.node.dispatch(f.peers, { kind: "peers.connected", peer, root });
}

/** Starts the send and lets its collection find nothing stored, so it asks for hydration. */
export function reachHydration(f: Fixture): void {
  f.node.dispatch(f.wallet, { kind: "wallet_send.start", rpcId });
  const req = (f.rec.collects.at(-1) as Held<CollectRequest, Collected>).request;
  f.node.dispatch(f.wallet, {
    kind: "wallet_send.persisted_page",
    request: req,
    result: page(req, [], 0, 0, true),
  });
}

/** Delivers what the node holds, until nothing is. */
export function deliverAll(f: Fixture): void {
  while (f.node.deliverNext() !== undefined) {}
}

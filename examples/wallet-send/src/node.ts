// The light node around wallet send: the root component, which holds the
// rest of the node (the RPC requests, the chain's UTXO root, the mempool),
// reads it to give its children their context (`planStart`,
// `collectionGuard`, a hydration's peers and mempool spends), owns the
// node's own I/O, and lowers its children's Outputs into its own Actions.
// Its children are wallet send, partial-ledger sync (which hydrates a send
// that lacks data) and the network layer, `peers`.

import {
  bugCondition,
  child,
  component,
  field,
  message,
  Pending,
  type Reply,
  type RequestId,
  type Timer,
  type Timestamp,
  timerFired,
} from "causet";
import {
  type BlockHash,
  type Commitment,
  type Owner,
  type Root,
  type RpcId,
  rejected,
  type SendRequest,
  type SendResponse,
  type SubmittedTx,
  showOwner,
  showRpc,
  type Utxo,
} from "./domain.ts";
import { Mempool } from "./mempool.ts";
import {
  type LedgerStores,
  type PartialLedgerAction,
  type PartialLedgerOutput,
  PartialLedgerState,
  partialLedgerOutput,
  partialLedgerSync,
  type Verifier,
} from "./partial-ledger.ts";
import {
  emptyPeers,
  type PeersOutput,
  type PeersState,
  peers,
  peersInvariants,
  peersOutput,
  requestKey,
  serving,
  type Wire,
} from "./peers.ts";
import {
  type CollectRequest,
  type MempoolRequest,
  type PageResult,
  type ProveRequest,
  validatePersistedChunk,
  WalletSendState,
} from "./state.ts";
import {
  type CollectionGuard,
  type StartPlan,
  type WalletSendOutput,
  walletSend,
} from "./wallet-send.ts";

/** An RPC's progress, as far as wallet send is concerned: `syncing` while it waits for hydration. */
export type RpcStatus = "pending" | "syncing";

export interface RpcRequest {
  readonly req: SendRequest;
  readonly status: RpcStatus;
}

/** Which answer a send waits for, by the request it answers. */
export type Answer =
  /** The next persisted page of a collection attempt. */
  | { readonly kind: "page"; readonly request: RequestId }
  /** The proof of an attempt. */
  | { readonly kind: "proof"; readonly request: RequestId }
  /** A hydration, by its query. */
  | { readonly kind: "hydration"; readonly request: RequestId };

function sameAnswer(a: Answer, b: Answer): boolean {
  return a.kind === b.kind && a.request.equals(b.request);
}

/** An answer a send waits for. */
export interface Awaited {
  readonly rpcId: RpcId;
  readonly answer: Answer;
}

export interface NodeState {
  /** Pending wallet-send RPCs; answered ones are removed. */
  readonly rpc: ReadonlyMap<RpcId, RpcRequest>;
  /** The best tip's UTXO root. */
  readonly chainRoot: Root;
  readonly mempool: Mempool;
  readonly walletSend: WalletSendState;
  /** Partial-ledger sync: probes, the wallet cache, hydrations. */
  readonly ledger: PartialLedgerState;
  readonly peers: PeersState;
  /**
   * A deadline for every answer the node waits for, by the deadline's own
   * ID: armed with each request it sends out, cleared by that answer. A send
   * can wait for two at once (a hydration query still out while a restarted
   * collection reads pages), so each has its own.
   */
  readonly deadlines: Pending<Awaited>;
}

/**
 * How long a send waits for any one answer (a page, a proof, a hydration)
 * before it gives up: 30 s, in nanoseconds.
 */
export const ANSWER_TIMEOUT = 30_000_000_000;

export function nodeState(tip: BlockHash, root: Root): NodeState {
  return {
    rpc: new Map(),
    chainRoot: root,
    mempool: Mempool.create(tip, root),
    walletSend: WalletSendState.empty(),
    ledger: new PartialLedgerState(),
    peers: emptyPeers(),
    deadlines: Pending.empty(),
  };
}

/** Whether the send's hydration is probing or storing. */
export function hydrating(state: NodeState, rpcId: RpcId): boolean {
  const h = state.ledger.hydrations.get(rpcId);
  return h !== undefined && h.stage.kind !== "waiting";
}

/** Whether the RPC is still waiting for its answer. */
export function rpcPending(state: NodeState, rpcId: RpcId): boolean {
  return state.rpc.has(rpcId);
}

/**
 * The children's invariants; that no send works while its hydration probes
 * or stores; and that every probe out is a request the network has
 * outstanding. What is wrong, if anything.
 */
export function nodeInvariants(state: NodeState): string | undefined {
  const broken =
    state.walletSend.invariants() ?? state.ledger.invariants() ?? peersInvariants(state.peers);
  if (broken !== undefined) return broken;
  const working = state.walletSend.working().find((r) => hydrating(state, r));
  if (working !== undefined) return `${showRpc(working)} works while its hydration is out`;
  for (const probe of state.ledger.jobList()) {
    if (probe.phase.kind !== "pending") continue;
    const outstanding = state.peers.outstanding.get(requestKey(probe.phase.requestId));
    if (
      outstanding === undefined ||
      outstanding.peer !== probe.peer ||
      !outstanding.correlation.equals(probe.id)
    ) {
      return `job ${probe.id.toString()} waits on ${probe.phase.requestId.toString()}, which the network does not have out`;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The node's Services: the UTXO database, the prover, the RPC transport, and
// partial-ledger sync's network, verifier and stores. Each answers through
// the Event it is given a Reply for.

export interface Collected {
  readonly kind: "node.collected";
  readonly request: CollectRequest;
  readonly result: PageResult;
}

export const collected = message<Collected>("node.collected");

/** A proof's result: the transaction, or why the prover failed. */
export type ProofResult =
  | { readonly ok: true; readonly tx: SubmittedTx }
  | { readonly ok: false; readonly error: string };

export interface Proved {
  readonly kind: "node.proved";
  readonly requestId: RequestId;
  readonly rpcId: RpcId;
  readonly result: ProofResult;
}

export const proved = message<Proved>("node.proved");

export interface UtxoDb {
  collect(request: CollectRequest, reply: Reply<Collected>): void;
}

export interface Prover {
  prove(request: ProveRequest, reply: Reply<Proved>): void;
}

export interface Responder {
  respond(rpcId: RpcId, response: SendResponse): void;
}

/** The Services of every component of the node. */
export interface NodeServices {
  /** Reads the proved UTXOs partial-ledger sync stored. */
  readonly db: UtxoDb;
  readonly prover: Prover;
  readonly responder: Responder;
  readonly wire: Wire;
  readonly verifier: Verifier;
  readonly stores: LedgerStores;
  /** The answer deadlines, the network's timeouts, hydration's retries. */
  readonly timer: Timer;
}

// ---------------------------------------------------------------------------
// The root

export type NodeAction =
  /** A wallet-send RPC arrives, and wallet send starts on it. */
  | { readonly kind: "node.send"; readonly rpcId: RpcId; readonly req: SendRequest }
  | { readonly kind: "node.start"; readonly rpcId: RpcId }
  | { readonly kind: "node.cancel"; readonly rpcId: RpcId }
  /** The heartbeat: at most one mempool page continues, round robin. */
  | { readonly kind: "node.check_timeouts" }
  /** A deadline fired: if its send still waits on that answer, the send gives up. */
  | { readonly kind: "node.expired"; readonly deadline: RequestId }
  | { readonly kind: "node.scan_mempool"; readonly request: MempoolRequest }
  | {
      readonly kind: "node.persisted_page";
      readonly request: CollectRequest;
      readonly result: PageResult;
    }
  | {
      readonly kind: "node.proved";
      readonly requestId: RequestId;
      readonly rpcId: RpcId;
      readonly result: ProofResult;
    }
  /** Lowered from wallet send. */
  | { readonly kind: "node.collect"; readonly request: CollectRequest }
  | { readonly kind: "node.prove"; readonly request: ProveRequest }
  | {
      readonly kind: "node.hydration_query";
      readonly rpcId: RpcId;
      readonly anchorRoot: Root;
      readonly selectionError: string;
    }
  | { readonly kind: "node.hydration_forget"; readonly rpcId: RpcId }
  /** Lowered from partial-ledger sync and the network. */
  | { readonly kind: "node.ledger"; readonly output: PartialLedgerOutput }
  | { readonly kind: "node.peers"; readonly output: PeersOutput }
  | { readonly kind: "node.submit"; readonly tx: SubmittedTx }
  | { readonly kind: "node.respond"; readonly rpcId: RpcId; readonly response: SendResponse }
  /**
   * The world: a transaction enters the mempool, a new tip, the mempool alone
   * moving to a new tip, an RPC whose client went away unanswered.
   */
  | {
      readonly kind: "node.mempool_tx";
      readonly inputs: readonly Commitment[];
      readonly outputs: readonly Utxo[];
    }
  | { readonly kind: "node.new_tip"; readonly tip: BlockHash; readonly root: Root }
  | { readonly kind: "node.mempool_tip"; readonly tip: BlockHash }
  /** Test only: drops an RPC without answering it, which the node itself never does. */
  | { readonly kind: "node.rpc_gone"; readonly rpcId: RpcId };

export const nodeAction = message<NodeAction>("node.action", {
  nested: {
    "node.ledger": { field: "output", message: partialLedgerOutput },
    "node.peers": { field: "output", message: peersOutput },
  },
});

export type NodeEffect =
  | { readonly kind: "node.collect"; readonly request: CollectRequest }
  | { readonly kind: "node.prove"; readonly request: ProveRequest }
  | { readonly kind: "node.respond"; readonly rpcId: RpcId; readonly response: SendResponse }
  | { readonly kind: "node.arm"; readonly deadline: RequestId };

export const nodeEffect = message<NodeEffect>("node.effect");

export const WALLET_SEND = child<NodeState>()("wallet_send", walletSend);
export const LEDGER = child<NodeState>()("ledger", partialLedgerSync);
export const PEERS = child<NodeState>()("peers", peers);

export const node = component<NodeState, NodeServices>()({
  name: "node",
  actions: nodeAction,
  effects: nodeEffect,
  // The enabling checks that read the RPC and wallet send.
  isEnabled(state, action) {
    const ws = state.walletSend;
    switch (action.kind) {
      case "node.send":
        return !state.rpc.has(action.rpcId);
      // Not while the send's probe is out or its results are being stored:
      // a collection started then would outlive the hydration, whose own
      // retry would then be refused.
      case "node.start":
        return (
          rpcPending(state, action.rpcId) &&
          ws.canStart(action.rpcId) &&
          !hydrating(state, action.rpcId)
        );
      case "node.cancel":
        return ws.hasWork(action.rpcId);
      case "node.scan_mempool":
        return ws.isCollectingMempool(action.request);
      case "node.persisted_page":
        return ws.isCollectingPersisted(action.request);
      case "node.proved":
        return ws.isProving(action.rpcId, action.requestId);
      default:
        return true;
    }
  },
  reduce(ctx, action, meta) {
    switch (action.kind) {
      case "node.send": {
        const rpc = new Map(ctx.state.rpc);
        rpc.set(action.rpcId, { req: action.req, status: "pending" });
        ctx.set({ ...ctx.state, rpc });
        ctx.emitAction({ kind: "node.start", rpcId: action.rpcId });
        return;
      }
      case "node.start": {
        const plan = planStart(ctx.state, action.rpcId, meta.time);
        ctx.reduceChild(WALLET_SEND, { kind: "wallet_send.start", rpcId: action.rpcId, plan });
        return;
      }
      case "node.cancel":
        // Nothing of the cancelled work is awaited any more.
        ctx.set(forgetDeadlines(ctx.state, action.rpcId));
        ctx.reduceChild(WALLET_SEND, { kind: "wallet_send.cancel", rpcId: action.rpcId });
        return;
      case "node.check_timeouts": {
        const next = ctx.state.walletSend.nextMempoolScanRequest();
        if (!next.ok) {
          bugCondition("wallet-send mempool scan readiness is inconsistent", {
            rpc_id: showRpc(next.rpcId),
          });
        } else if (next.request !== undefined) {
          ctx.emitAction({ kind: "node.scan_mempool", request: next.request });
        }
        return;
      }
      case "node.scan_mempool": {
        const { request } = action;
        const state = ctx.state;
        const guard = collectionGuard(state, request.rpcId, request.requestId);
        const chunk =
          guard === "continue"
            ? state.mempool.ownedOutputsChunk(
                request.cursor,
                request.maxScanPositions,
                request.maxMatches,
              )
            : undefined;
        ctx.reduceChild(WALLET_SEND, { kind: "wallet_send.mempool_chunk", request, guard, chunk });
        return;
      }
      case "node.persisted_page": {
        const { request, result } = action;
        ctx.set(answered(ctx.state, { kind: "page", request: request.requestId }));
        const state = ctx.state;
        const guard = collectionGuard(state, request.rpcId, request.requestId);
        const spent = new Set<Commitment>();
        if (
          result.ok &&
          guard === "continue" &&
          validatePersistedChunk(request, result.chunk) === undefined
        ) {
          for (const [c] of result.chunk.utxos) if (state.mempool.hasSpend(c)) spent.add(c);
        }
        ctx.reduceChild(WALLET_SEND, {
          kind: "wallet_send.owned_chunk",
          request,
          result,
          guard,
          spent,
        });
        return;
      }
      case "node.proved": {
        const { requestId, rpcId, result } = action;
        ctx.set(answered(ctx.state, { kind: "proof", request: requestId }));
        const pending = rpcPending(ctx.state, rpcId);
        ctx.reduceChild(
          WALLET_SEND,
          result.ok
            ? { kind: "wallet_send.prepared", requestId, rpcId, tx: result.tx, rpcPending: pending }
            : {
                kind: "wallet_send.proving_rejected",
                requestId,
                rpcId,
                error: result.error,
                rpcPending: pending,
              },
        );
        return;
      }
      case "node.collect": {
        const deadline = ctx.newRequest();
        ctx.set(
          awaitAnswer(ctx.state, deadline, action.request.rpcId, {
            kind: "page",
            request: action.request.requestId,
          }),
        );
        ctx.emitEffect({ kind: "node.collect", request: action.request });
        ctx.emitEffect({ kind: "node.arm", deadline });
        return;
      }
      case "node.prove": {
        const deadline = ctx.newRequest();
        ctx.set(
          awaitAnswer(ctx.state, deadline, action.request.rpcId, {
            kind: "proof",
            request: action.request.requestId,
          }),
        );
        ctx.emitEffect({ kind: "node.prove", request: action.request });
        ctx.emitEffect({ kind: "node.arm", deadline });
        return;
      }
      case "node.expired": {
        // An answer that came in time cleared its deadline: stale.
        const taken = ctx.state.deadlines.take(action.deadline);
        if (taken === undefined) return;
        const [awaited, deadlines] = taken;
        ctx.set({ ...ctx.state, deadlines });
        // So is one whose attempt has ended since, whatever ended it.
        if (!stillAwaited(ctx.state, awaited)) return;
        const rpcId = awaited.rpcId;
        ctx.set(forgetDeadlines(ctx.state, rpcId));
        ctx.reduceChild(WALLET_SEND, { kind: "wallet_send.cancel", rpcId });
        const response = rejected("timed out waiting for an answer");
        ctx.emitAction({ kind: "node.respond", rpcId, response });
        return;
      }
      case "node.hydration_query":
        ctx.reduceChild(
          LEDGER,
          hydrationQuery(ctx.state, action.rpcId, action.anchorRoot, action.selectionError),
        );
        return;
      case "node.hydration_forget":
        ctx.reduceChild(LEDGER, { kind: "ledger.forget", rpcId: action.rpcId });
        return;
      case "node.ledger": {
        const output = action.output;
        switch (output.kind) {
          case "ledger.request":
            ctx.reduceChild(PEERS, {
              kind: "peers.request",
              peer: output.peer,
              correlation: output.job,
              request: output.request,
            });
            return;
          // A hydration began: the send is syncing, and waits for it at most
          // `ANSWER_TIMEOUT`.
          case "ledger.syncing": {
            const rpc = ctx.state.rpc.get(output.rpcId);
            if (rpc !== undefined) {
              const all = new Map(ctx.state.rpc);
              all.set(output.rpcId, { ...rpc, status: "syncing" });
              ctx.set({ ...ctx.state, rpc: all });
            }
            const deadline = ctx.newRequest();
            ctx.set(
              awaitAnswer(ctx.state, deadline, output.rpcId, {
                kind: "hydration",
                request: output.query,
              }),
            );
            ctx.emitEffect({ kind: "node.arm", deadline });
            return;
          }
          case "ledger.retry":
            ctx.set(hydrationEnded(ctx.state, output.rpcId));
            if (rpcPending(ctx.state, output.rpcId)) {
              ctx.emitAction({ kind: "node.start", rpcId: output.rpcId });
            }
            return;
          case "ledger.rejected":
            ctx.set(hydrationEnded(ctx.state, output.rpcId));
            if (rpcPending(ctx.state, output.rpcId)) {
              ctx.reduceChild(WALLET_SEND, {
                kind: "wallet_send.rejected",
                rpcId: output.rpcId,
                error: output.error,
              });
            }
            return;
        }
        return;
      }
      case "node.peers":
        ctx.reduceChild(LEDGER, lowerPeers(action.output));
        return;
      case "node.submit":
        ctx.set({ ...ctx.state, mempool: ctx.state.mempool.submit(action.tx) });
        return;
      // The answer finishes the RPC: the request goes, and wallet send is
      // told to cancel whatever it still holds for it.
      case "node.respond": {
        const { rpcId, response } = action;
        const state = forgetDeadlines(ctx.state, rpcId);
        if (!state.rpc.has(rpcId)) {
          ctx.set(state);
          return;
        }
        const rpc = new Map(state.rpc);
        rpc.delete(rpcId);
        ctx.set({ ...state, rpc });
        ctx.emitEffect({ kind: "node.respond", rpcId, response });
        ctx.emitAction({ kind: "node.cancel", rpcId });
        return;
      }
      case "node.mempool_tx":
        ctx.set({ ...ctx.state, mempool: ctx.state.mempool.accept(action.inputs, action.outputs) });
        return;
      case "node.new_tip":
        ctx.set({
          ...ctx.state,
          chainRoot: action.root,
          mempool: ctx.state.mempool.withTip(action.tip).withTipRoot(action.root),
        });
        return;
      case "node.mempool_tip":
        ctx.set({ ...ctx.state, mempool: ctx.state.mempool.withTip(action.tip) });
        return;
      case "node.rpc_gone": {
        const rpc = new Map(ctx.state.rpc);
        rpc.delete(action.rpcId);
        ctx.set({ ...ctx.state, rpc });
        return;
      }
    }
  },
  handle(ctx, effect) {
    switch (effect.kind) {
      case "node.collect":
        ctx.service.db.collect(effect.request, ctx.reply(collected));
        return;
      case "node.prove":
        ctx.service.prover.prove(effect.request, ctx.reply(proved));
        return;
      case "node.respond":
        ctx.service.responder.respond(effect.rpcId, effect.response);
        return;
      case "node.arm":
        ctx.service.timer.after(ANSWER_TIMEOUT, ctx.reply(timerFired), effect.deadline);
        return;
    }
  },
  register(r) {
    r.child(WALLET_SEND, {
      lens: field("walletSend"),
      onOutput: (output, port) => port.emitAction(lowerWalletSend(output)),
    });
    r.child(LEDGER, {
      lens: field("ledger"),
      service: (services) => services,
      onOutput: (output, port) => port.emitAction({ kind: "node.ledger", output }),
    });
    r.child(PEERS, {
      lens: field("peers"),
      service: (services) => services,
      onOutput: (output, port) => port.emitAction({ kind: "node.peers", output }),
    });
    r.event(collected, (event, port) =>
      port.emitAction({
        kind: "node.persisted_page",
        request: event.request,
        result: event.result,
      }),
    );
    r.event(proved, (event, port) => port.emitAction(event));
    r.event(timerFired, (fired, port) =>
      port.emitAction({ kind: "node.expired", deadline: fired.request }),
    );
  },
});

/** Arms a deadline, `deadline`, for an answer `rpcId` now waits for. */
function awaitAnswer(
  state: NodeState,
  deadline: RequestId,
  rpcId: RpcId,
  answer: Answer,
): NodeState {
  return { ...state, deadlines: state.deadlines.add(deadline, { rpcId, answer }) };
}

/**
 * Whether the send still waits for this answer: the attempt that asked is
 * still the send's current one.
 */
function stillAwaited(state: NodeState, awaited: Awaited): boolean {
  const { rpcId, answer } = awaited;
  switch (answer.kind) {
    case "page":
      return state.walletSend.collectionPins(rpcId, answer.request) !== undefined;
    case "proof":
      return state.walletSend.isProving(rpcId, answer.request);
    case "hydration":
      return state.ledger.hydrationQuery(rpcId)?.equals(answer.request) ?? false;
  }
}

/** An awaited answer came: its deadline goes, and fires stale. */
function answered(state: NodeState, answer: Answer): NodeState {
  return { ...state, deadlines: state.deadlines.retain((_, a) => !sameAnswer(a.answer, answer)) };
}

/** Nothing of the send's is awaited any more. */
function forgetDeadlines(state: NodeState, rpcId: RpcId): NodeState {
  return { ...state, deadlines: state.deadlines.retain((_, a) => a.rpcId !== rpcId) };
}

/** A send's hydration ended: its deadline goes. */
function hydrationEnded(state: NodeState, rpcId: RpcId): NodeState {
  return {
    ...state,
    deadlines: state.deadlines.retain((_, a) => a.rpcId !== rpcId || a.answer.kind !== "hydration"),
  };
}

/** The network's reports, as partial-ledger sync's Actions. */
function lowerPeers(output: PeersOutput): PartialLedgerAction {
  switch (output.kind) {
    case "peers.started":
      return {
        kind: "ledger.started",
        job: output.correlation,
        peer: output.peer,
        requestId: output.requestId,
        request: output.request,
      };
    case "peers.answered":
      return {
        kind: "ledger.answered",
        job: output.correlation,
        peer: output.peer,
        requestId: output.requestId,
        answer: output.answer,
      };
    case "peers.failed":
      return {
        kind: "ledger.failed",
        job: output.correlation,
        peer: output.peer,
        requestId: output.requestId,
        error: output.error,
      };
    case "peers.refused":
      return { kind: "ledger.refused", job: output.correlation, peer: output.peer };
    case "peers.gone":
      return { kind: "ledger.peer_gone", peer: output.peer };
  }
}

/**
 * A hydration query, with what partial-ledger sync cannot read itself: the
 * send's owner and amount, whether it is pending, the peers serving its
 * anchor root, and which of the owner's known UTXOs the mempool spends.
 */
export function hydrationQuery(
  state: NodeState,
  rpcId: RpcId,
  anchorRoot: Root,
  selectionError: string,
): PartialLedgerAction {
  const rpc = state.rpc.get(rpcId);
  const owner: Owner = rpc?.req.from ?? 0;
  const required = rpc === undefined ? 0 : rpc.req.amount + (rpc.req.fee ?? 0);
  const spent = new Set<Commitment>();
  for (const entry of state.ledger.cache.get(owner)?.values() ?? []) {
    if (state.mempool.hasSpend(entry.commitment)) spent.add(entry.commitment);
  }
  return {
    kind: "ledger.query",
    rpcId,
    anchorRoot,
    selectionError,
    owner,
    required,
    rpcPending: rpc !== undefined,
    serving: serving(state.peers, anchorRoot),
    spent,
  };
}

/** Wallet send's Outputs become the node's Actions, in order. */
function lowerWalletSend(output: WalletSendOutput): NodeAction {
  switch (output.kind) {
    case "wallet_send.collect":
      return { kind: "node.collect", request: output.request };
    case "wallet_send.scan_mempool":
      return { kind: "node.scan_mempool", request: output.request };
    case "wallet_send.prove":
      return { kind: "node.prove", request: output.request };
    case "wallet_send.restart":
      return { kind: "node.start", rpcId: output.rpcId };
    case "wallet_send.hydration_query":
      return {
        kind: "node.hydration_query",
        rpcId: output.rpcId,
        anchorRoot: output.anchorRoot,
        selectionError: output.selectionError,
      };
    case "wallet_send.hydration_forget":
      return { kind: "node.hydration_forget", rpcId: output.rpcId };
    case "wallet_send.submit":
      return { kind: "node.submit", tx: output.tx };
    case "wallet_send.respond":
      return { kind: "node.respond", rpcId: output.rpcId, response: output.response };
  }
}

/** What `start` will do, read from the node. */
export function planStart(state: NodeState, rpcId: RpcId, time: Timestamp): StartPlan {
  const rpc = state.rpc.get(rpcId);
  if (rpc === undefined) {
    bugCondition("rpc not found in wallet-send start", { rpc_id: showRpc(rpcId) });
    return { kind: "noop" };
  }
  const req = rpc.req;
  // One send per owner: a concurrent send is rejected rather than given its
  // own inputs.
  if (!state.walletSend.ownerIsAvailable(rpcId, req.from)) {
    return {
      kind: "reject",
      error: `wallet send already pending for owner ${showOwner(req.from)}`,
      req,
    };
  }
  if (req.amount === 0) return { kind: "reject", req, error: "amount must be greater than zero" };
  if (!Number.isSafeInteger(req.amount + (req.fee ?? 0))) {
    return { kind: "reject", req, error: "amount+fee overflow" };
  }
  return {
    kind: "collect",
    anchorRoot: state.chainRoot,
    timestampMs: Math.floor(time / 1_000_000),
    mempoolCursor: state.mempool.beginOwnedScan(req.from),
    req,
  };
}

/** Whether a collection may go on, read from the node. */
export function collectionGuard(
  state: NodeState,
  rpcId: RpcId,
  requestId: RequestId,
): CollectionGuard {
  const rpc = state.rpc.get(rpcId);
  if (rpc === undefined) return "noop";
  if (!state.walletSend.collectionMatchesRpcRequest(rpcId, requestId, rpc.req)) return "noop";
  const pins = state.walletSend.collectionPins(rpcId, requestId);
  if (pins === undefined) return "noop";
  const [anchorRoot, cursor] = pins;
  if (
    state.chainRoot !== anchorRoot ||
    state.mempool.tipRoot !== anchorRoot ||
    !state.mempool.validateCursor(cursor)
  ) {
    return "retry";
  }
  return "continue";
}

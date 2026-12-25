// The light node around wallet send: the root component, which holds the
// rest of the node (the RPC requests, the chain's UTXO root, the mempool),
// reads it to tell its children what they need of it (`sendFacts`, a
// hydration's peers and mempool spends), answers RPCs, and lowers its
// children's Outputs: into its own Actions where it has something to decide
// or record, straight to a sibling where it does not. Its children are
// wallet send, partial-ledger sync (which hydrates a send that lacks data)
// and the network layer, `peers`.

import {
  bugCondition,
  child,
  component,
  field,
  message,
  Pending,
  type RequestId,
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
  PartialLedgerState,
  partialLedgerSync,
  type Verifier,
} from "./partial-ledger.ts";
import {
  emptyPeers,
  type PeersOutput,
  type PeersState,
  peers,
  peersInvariants,
  requestKey,
  serving,
  type Wire,
} from "./peers.ts";
import { validatePersistedChunk, WalletSendState } from "./state.ts";
import {
  ANSWER_TIMEOUT,
  type CollectionGuard,
  type SendFacts,
  type SendServices,
  type StartPlan,
  TIMED_OUT,
  type WalletSendAction,
  walletSend,
} from "./wallet-send.ts";

/** An RPC's progress, as far as wallet send is concerned: `syncing` while it waits for hydration. */
export type RpcStatus = "pending" | "syncing";

export interface RpcRequest {
  readonly req: SendRequest;
  readonly status: RpcStatus;
}

/** A hydration a send waits for, by its query. */
export interface AwaitedHydration {
  readonly rpcId: RpcId;
  readonly query: RequestId;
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
   * A deadline for every hydration a send waits for, by the deadline's own
   * ID: armed as it begins, cleared as it ends. Wallet send keeps its own for
   * pages and proofs, and can be waiting for one of those too (a hydration
   * query still out while a restarted collection reads pages).
   */
  readonly deadlines: Pending<AwaitedHydration>;
}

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
 * The children's invariants; that every hydration deadline is for one a send
 * still waits for; that no send works while its hydration probes or stores;
 * and that every probe out is a request the network has outstanding. What is
 * wrong, if anything.
 */
export function nodeInvariants(state: NodeState): string | undefined {
  const broken =
    state.walletSend.invariants() ?? state.ledger.invariants() ?? peersInvariants(state.peers);
  if (broken !== undefined) return broken;
  for (const { rpcId, query } of state.deadlines.values()) {
    if (!state.ledger.hydrationQuery(rpcId)?.equals(query)) {
      return `a deadline outlived its hydration: ${showRpc(rpcId)}'s ${query.toString()}`;
    }
  }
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
// The node's Services: the RPC transport, and its children's: wallet send's
// UTXO database and prover, partial-ledger sync's network, verifier and
// stores.

export interface Responder {
  respond(rpcId: RpcId, response: SendResponse): void;
}

/** The Services of every component of the node. */
export interface NodeServices extends SendServices {
  readonly responder: Responder;
  readonly wire: Wire;
  readonly verifier: Verifier;
  readonly stores: LedgerStores;
  /** The answer deadlines, the network's timeouts, hydration's retries. */
  readonly timer: SendServices["timer"];
}

// ---------------------------------------------------------------------------
// The root

export type NodeAction =
  /** A wallet-send RPC arrives, and wallet send starts on it. */
  | { readonly kind: "node.send"; readonly rpcId: RpcId; readonly req: SendRequest }
  | { readonly kind: "node.cancel"; readonly rpcId: RpcId }
  /** The heartbeat. */
  | { readonly kind: "node.check_timeouts" }
  /** A hydration's deadline fired: if its send still waits on it, the send gives up. */
  | { readonly kind: "node.expired"; readonly deadline: RequestId }
  /** Lowered from wallet send, as `node.submit` and `node.respond` are. */
  | {
      readonly kind: "node.hydration_query";
      readonly rpcId: RpcId;
      readonly anchorRoot: Root;
      readonly selectionError: string;
    }
  /** Lowered from partial-ledger sync: a hydration began, or ended. */
  | { readonly kind: "node.hydration_began"; readonly rpcId: RpcId; readonly query: RequestId }
  | {
      readonly kind: "node.hydration_ended";
      readonly rpcId: RpcId;
      /** Why it cannot be tried again, if it cannot. */
      readonly error: string | undefined;
    }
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

export const nodeAction = message<NodeAction>("node.action");

export type NodeEffect =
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
  isEnabled(state, action) {
    switch (action.kind) {
      case "node.send":
        return !state.rpc.has(action.rpcId);
      case "node.cancel":
        return state.walletSend.hasWork(action.rpcId);
      default:
        return true;
    }
  },
  reduce(ctx, action) {
    switch (action.kind) {
      case "node.send": {
        const rpc = new Map(ctx.state.rpc);
        rpc.set(action.rpcId, { req: action.req, status: "pending" });
        ctx.set({ ...ctx.state, rpc });
        ctx.toChild(WALLET_SEND, { kind: "wallet_send.start", rpcId: action.rpcId });
        return;
      }
      case "node.cancel":
        // Nothing of the cancelled work is awaited any more.
        ctx.set(hydrationEnded(ctx.state, action.rpcId));
        ctx.reduceChild(WALLET_SEND, { kind: "wallet_send.cancel", rpcId: action.rpcId });
        return;
      case "node.check_timeouts":
        ctx.toChild(WALLET_SEND, { kind: "wallet_send.continue_scans" });
        return;
      case "node.expired": {
        // A hydration that ended in time cleared its deadline: stale.
        const taken = ctx.state.deadlines.take(action.deadline);
        if (taken === undefined) return;
        const [{ rpcId, query }, deadlines] = taken;
        ctx.set({ ...ctx.state, deadlines });
        if (!ctx.state.ledger.hydrationQuery(rpcId)?.equals(query)) return;
        ctx.reduceChild(WALLET_SEND, { kind: "wallet_send.cancel", rpcId });
        ctx.emitAction({ kind: "node.respond", rpcId, response: rejected(TIMED_OUT) });
        return;
      }
      case "node.hydration_query":
        ctx.reduceChild(
          LEDGER,
          hydrationQuery(ctx.state, action.rpcId, action.anchorRoot, action.selectionError),
        );
        return;
      // The send is syncing, and waits for the hydration at most
      // `ANSWER_TIMEOUT`.
      case "node.hydration_began": {
        const { rpcId, query } = action;
        const deadline = ctx.newRequest();
        const rpc = new Map(ctx.state.rpc);
        const waiting = rpc.get(rpcId);
        if (waiting !== undefined) rpc.set(rpcId, { ...waiting, status: "syncing" });
        const deadlines = ctx.state.deadlines.add(deadline, { rpcId, query });
        ctx.set({ ...ctx.state, rpc, deadlines });
        ctx.emitEffect({ kind: "node.arm", deadline });
        return;
      }
      case "node.hydration_ended": {
        const { rpcId, error } = action;
        ctx.set(hydrationEnded(ctx.state, rpcId));
        if (!rpcPending(ctx.state, rpcId)) return;
        ctx.toChild(
          WALLET_SEND,
          error === undefined
            ? { kind: "wallet_send.start", rpcId }
            : { kind: "wallet_send.rejected", rpcId, error },
        );
        return;
      }
      case "node.submit":
        ctx.set({ ...ctx.state, mempool: ctx.state.mempool.submit(action.tx) });
        return;
      // The answer finishes the RPC: the request goes, and wallet send is
      // told to cancel whatever it still holds for it.
      case "node.respond": {
        const { rpcId, response } = action;
        const state = hydrationEnded(ctx.state, rpcId);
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
      service: (services) => services,
      guard: maySend,
      facts: sendFacts,
      onOutput(output, port) {
        switch (output.kind) {
          case "wallet_send.hydration_query":
            port.emitAction({ ...output, kind: "node.hydration_query" });
            return;
          case "wallet_send.hydration_forget":
            port.toChild(LEDGER, { kind: "ledger.forget", rpcId: output.rpcId });
            return;
          case "wallet_send.submit":
            port.emitAction({ kind: "node.submit", tx: output.tx });
            return;
          case "wallet_send.respond":
            port.emitAction({ ...output, kind: "node.respond" });
            return;
        }
      },
    });
    r.child(LEDGER, {
      lens: field("ledger"),
      service: (services) => services,
      onOutput(output, port) {
        switch (output.kind) {
          case "ledger.request": {
            const { peer, job, request } = output;
            port.toChild(PEERS, { kind: "peers.request", peer, correlation: job, request });
            return;
          }
          case "ledger.syncing":
            port.emitAction({ ...output, kind: "node.hydration_began" });
            return;
          case "ledger.retry": {
            const { rpcId } = output;
            port.emitAction({ kind: "node.hydration_ended", rpcId, error: undefined });
            return;
          }
          case "ledger.rejected":
            port.emitAction({ ...output, kind: "node.hydration_ended" });
            return;
        }
      },
    });
    // The network's answers are partial-ledger sync's.
    r.child(PEERS, {
      lens: field("peers"),
      service: (services) => services,
      onOutput: (output, port) => port.toChild(LEDGER, lowerPeers(output)),
    });
    r.event(timerFired, (fired, port) =>
      port.emitAction({ kind: "node.expired", deadline: fired.request }),
    );
  },
});

/** A send's hydration ended: its deadline goes. */
function hydrationEnded(state: NodeState, rpcId: RpcId): NodeState {
  return { ...state, deadlines: state.deadlines.retain((_, a) => a.rpcId !== rpcId) };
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

/**
 * What wallet send's own State cannot say of a start. Not while the send's
 * probe is out or its results are being stored: a collection started then
 * would outlive the hydration, whose own retry would then be refused.
 */
function maySend(state: NodeState, action: WalletSendAction): boolean {
  if (action.kind !== "wallet_send.start") return true;
  return rpcPending(state, action.rpcId) && !hydrating(state, action.rpcId);
}

/** What wallet send is told of the rest of the node. */
function sendFacts(state: NodeState, action: WalletSendAction, now: Timestamp): SendFacts {
  switch (action.kind) {
    case "wallet_send.start":
      return { kind: "start", plan: planStart(state, action.rpcId, now) };
    case "wallet_send.persisted_page": {
      const { request, result } = action;
      const guard = collectionGuard(state, request.rpcId, request.requestId);
      const spent = new Set<Commitment>();
      if (
        result.ok &&
        guard === "continue" &&
        validatePersistedChunk(request, result.chunk) === undefined
      ) {
        for (const [c] of result.chunk.utxos) if (state.mempool.hasSpend(c)) spent.add(c);
      }
      return { kind: "page", guard, spent };
    }
    case "wallet_send.scan_mempool": {
      const { rpcId, requestId, cursor, maxScanPositions, maxMatches } = action.request;
      const guard = collectionGuard(state, rpcId, requestId);
      const chunk =
        guard === "continue"
          ? state.mempool.ownedOutputsChunk(cursor, maxScanPositions, maxMatches)
          : undefined;
      return { kind: "mempool_page", guard, chunk };
    }
    case "wallet_send.proved":
      return { kind: "proved", rpcPending: rpcPending(state, action.rpcId) };
    case "wallet_send.cancel":
    case "wallet_send.continue_scans":
    case "wallet_send.expired":
    case "wallet_send.rejected":
      return { kind: "none" };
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

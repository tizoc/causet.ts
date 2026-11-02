// The wallet-send component.
//
// Its decisions depend on the rest of the node: whether the RPC is still
// pending, whether the chain and mempool still match an attempt's pins,
// which commitments the mempool already spends. A component sees its own
// State only, so that context arrives as data in its Actions (`StartPlan`,
// `CollectionGuard`, the spent commitments, whether the RPC is pending),
// computed by the parent, which can read it. Everything it asks of the rest
// of the node leaves as an Output, which the parent lowers (`node.ts`).

import { bugCondition, component, message, type RequestId } from "causet";
import {
  type Commitment,
  type Root,
  type RpcId,
  rejected,
  type SendRequest,
  type SendResponse,
  type SubmittedTx,
  showRpc,
} from "./domain.ts";
import type { ChunkResult, OwnedOutputsCursor } from "./mempool.ts";
import type {
  CollectRequest,
  MempoolRequest,
  PageResult,
  ProveRequest,
  WalletSendState,
} from "./state.ts";

/** What `Start` found when it read the node. */
export type StartPlan =
  | { readonly kind: "noop" }
  | { readonly kind: "reject"; readonly req: SendRequest; readonly error: string }
  | {
      readonly kind: "collect";
      readonly anchorRoot: Root;
      readonly timestampMs: number;
      readonly req: SendRequest;
      readonly mempoolCursor: OwnedOutputsCursor;
    };

/**
 * Whether a collection may go on, given the node's RPC, chain and mempool:
 * `continue` when everything still matches, `retry` when a pin went stale
 * (start the attempt again), `noop` when the RPC is gone or changed (drop
 * the attempt).
 */
export type CollectionGuard = "continue" | "retry" | "noop";

export type WalletSendAction =
  | { readonly kind: "wallet_send.cancel"; readonly rpcId: RpcId }
  | { readonly kind: "wallet_send.start"; readonly rpcId: RpcId; readonly plan: StartPlan }
  | {
      readonly kind: "wallet_send.owned_chunk";
      readonly request: CollectRequest;
      readonly result: PageResult;
      readonly guard: CollectionGuard;
      /** The page's commitments the mempool already spends. */
      readonly spent: ReadonlySet<Commitment>;
    }
  | {
      readonly kind: "wallet_send.mempool_chunk";
      readonly request: MempoolRequest;
      readonly guard: CollectionGuard;
      /** The page, read when the guard says to continue. */
      readonly chunk: ChunkResult | undefined;
    }
  | {
      readonly kind: "wallet_send.prepared";
      readonly requestId: RequestId;
      readonly rpcId: RpcId;
      readonly tx: SubmittedTx;
      readonly rpcPending: boolean;
    }
  | {
      readonly kind: "wallet_send.proving_rejected";
      readonly requestId: RequestId;
      readonly rpcId: RpcId;
      readonly error: string;
      readonly rpcPending: boolean;
    }
  | { readonly kind: "wallet_send.rejected"; readonly rpcId: RpcId; readonly error: string };

export const walletSendAction = message<WalletSendAction>("wallet_send.action");

/** What wallet send asks of the rest of the node, in order. */
export type WalletSendOutput =
  /** Read one persisted page. */
  | { readonly kind: "wallet_send.collect"; readonly request: CollectRequest }
  /** Read one mempool page now. */
  | { readonly kind: "wallet_send.scan_mempool"; readonly request: MempoolRequest }
  /** Build, sign and prove the transaction. */
  | { readonly kind: "wallet_send.prove"; readonly request: ProveRequest }
  /** Start the attempt again with a fresh plan. */
  | { readonly kind: "wallet_send.restart"; readonly rpcId: RpcId }
  | {
      readonly kind: "wallet_send.hydration_query";
      readonly rpcId: RpcId;
      readonly anchorRoot: Root;
      readonly selectionError: string;
    }
  | { readonly kind: "wallet_send.hydration_forget"; readonly rpcId: RpcId }
  | { readonly kind: "wallet_send.submit"; readonly tx: SubmittedTx }
  | {
      readonly kind: "wallet_send.respond";
      readonly rpcId: RpcId;
      readonly response: SendResponse;
    };

export const walletSendOutput = message<WalletSendOutput>("wallet_send.output");

/** What a reduction emits, gathered while the State is changed. */
interface Emits {
  readonly outputs: WalletSendOutput[];
  readonly actions: WalletSendAction[];
}

export const walletSend = component<WalletSendState>()({
  name: "wallet_send",
  actions: walletSendAction,
  outputs: walletSendOutput,
  // The checks on wallet send's own State; those that read the RPC are the
  // parent's, since only it can read the RPC.
  isEnabled(state, action) {
    switch (action.kind) {
      case "wallet_send.cancel":
        return state.hasWork(action.rpcId);
      case "wallet_send.start":
      case "wallet_send.rejected":
        return state.canStart(action.rpcId);
      case "wallet_send.owned_chunk":
        return state.isCollectingPersisted(action.request);
      case "wallet_send.mempool_chunk":
        return state.isCollectingMempool(action.request);
      case "wallet_send.prepared":
      case "wallet_send.proving_rejected":
        return state.isProving(action.rpcId, action.requestId);
    }
  },
  reduce(ctx, action) {
    const state = ctx.state.clone();
    const emits: Emits = { outputs: [], actions: [] };
    reduceInto(state, action, emits, () => ctx.newRequest());
    ctx.set(state);
    for (const output of emits.outputs) ctx.emitOutput(output);
    for (const next of emits.actions) ctx.emitAction(next);
  },
});

function reduceInto(
  state: WalletSendState,
  action: WalletSendAction,
  emits: Emits,
  newRequest: () => RequestId,
): void {
  const out = (output: WalletSendOutput): void => {
    emits.outputs.push(output);
  };
  switch (action.kind) {
    case "wallet_send.cancel":
      if (state.cancel(action.rpcId)) {
        out({ kind: "wallet_send.hydration_forget", rpcId: action.rpcId });
      }
      return;
    case "wallet_send.start": {
      const { rpcId, plan } = action;
      switch (plan.kind) {
        case "noop":
          return;
        case "reject":
          state.releaseOwner(rpcId);
          terminalRejection(emits, rpcId, plan.error);
          return;
        case "collect": {
          if (!state.reserveOwner(rpcId, plan.req.from)) {
            bugCondition("wallet-send owner reservation changed during reduction", {
              rpc_id: showRpc(rpcId),
            });
            return;
          }
          const requestId = newRequest();
          const begun = state.beginCollecting(
            requestId,
            rpcId,
            plan.anchorRoot,
            plan.timestampMs,
            plan.req,
            plan.mempoolCursor,
          );
          if (begun.ok) {
            out({ kind: "wallet_send.collect", request: begun.request });
          } else {
            state.releaseOwner(rpcId);
            terminalRejection(emits, rpcId, begun.error);
          }
          return;
        }
      }
      return;
    }
    case "wallet_send.owned_chunk": {
      const { request, result, guard, spent } = action;
      if (!pass(state, emits, request.rpcId, request.requestId, guard)) return;
      const transition = state.applyPersistedChunk(request, result, spent);
      if (transition === undefined) {
        bugCondition("wallet-send persisted chunk correlation changed during reduction", {
          rpc_id: showRpc(request.rpcId),
        });
        return;
      }
      switch (transition.kind) {
        case "collect":
          out({ kind: "wallet_send.collect", request: transition.request });
          return;
        case "scan_mempool":
          out({ kind: "wallet_send.scan_mempool", request: transition.request });
          return;
        case "hydrate":
          out({
            kind: "wallet_send.hydration_query",
            rpcId: request.rpcId,
            anchorRoot: transition.anchorRoot,
            selectionError: transition.selectionError,
          });
          return;
      }
      return;
    }
    case "wallet_send.mempool_chunk": {
      const { request, guard, chunk } = action;
      if (!pass(state, emits, request.rpcId, request.requestId, guard)) return;
      if (chunk === undefined) {
        bugCondition("missing wallet-send mempool chunk context", {
          rpc_id: showRpc(request.rpcId),
        });
        return;
      }
      if (!chunk.ok) {
        if (chunk.error === "stale") {
          if (state.finishCollecting(request.rpcId, request.requestId)) {
            out({ kind: "wallet_send.restart", rpcId: request.rpcId });
          }
          return;
        }
        bugCondition("wallet-send mempool owner scan failed", {
          rpc_id: showRpc(request.rpcId),
          error: "InvalidLimits",
        });
        if (state.finishCollecting(request.rpcId, request.requestId)) {
          emits.actions.push({
            kind: "wallet_send.rejected",
            rpcId: request.rpcId,
            error: "wallet-send mempool owner scan failed: InvalidLimits",
          });
        }
        return;
      }
      const transition = state.applyMempoolChunk(request, chunk.chunk);
      if (transition === undefined) {
        bugCondition("wallet-send mempool chunk correlation changed during reduction", {
          rpc_id: showRpc(request.rpcId),
        });
        return;
      }
      switch (transition.kind) {
        case "continue":
          return;
        case "prove":
          out({ kind: "wallet_send.prove", request: transition.request });
          return;
        case "hydrate":
          out({
            kind: "wallet_send.hydration_query",
            rpcId: request.rpcId,
            anchorRoot: transition.anchorRoot,
            selectionError: transition.selectionError,
          });
          return;
      }
      return;
    }
    case "wallet_send.prepared": {
      const { requestId, rpcId, tx, rpcPending } = action;
      if (!state.finishProving(rpcId, requestId)) return;
      // A deliberate limitation: the owner is released once the work is
      // queued, before the mempool admits it.
      state.releaseOwner(rpcId);
      if (!rpcPending) return;
      out({ kind: "wallet_send.hydration_forget", rpcId });
      out({ kind: "wallet_send.submit", tx });
      out({
        kind: "wallet_send.respond",
        rpcId,
        response: { queued: true, error: undefined, txId: tx.hash },
      });
      return;
    }
    case "wallet_send.proving_rejected": {
      const { requestId, rpcId, error, rpcPending } = action;
      if (!state.finishProving(rpcId, requestId)) return;
      state.releaseOwner(rpcId);
      if (rpcPending) terminalRejection(emits, rpcId, error);
      return;
    }
    case "wallet_send.rejected":
      state.releaseOwner(action.rpcId);
      terminalRejection(emits, action.rpcId, action.error);
      return;
  }
}

/**
 * What a `noop` or `retry` guard does to the attempt: whether the reducer
 * goes on.
 */
function pass(
  state: WalletSendState,
  emits: Emits,
  rpcId: RpcId,
  requestId: RequestId,
  guard: CollectionGuard,
): boolean {
  switch (guard) {
    case "continue":
      return true;
    case "noop":
      if (state.finishCollecting(rpcId, requestId)) state.releaseOwner(rpcId);
      return false;
    case "retry":
      if (state.finishCollecting(rpcId, requestId)) {
        emits.outputs.push({ kind: "wallet_send.restart", rpcId });
      }
      return false;
  }
}

/** Ends the send with an error: hydration is forgotten, the RPC answered. */
function terminalRejection(emits: Emits, rpcId: RpcId, error: string): void {
  emits.outputs.push({ kind: "wallet_send.hydration_forget", rpcId });
  emits.outputs.push({ kind: "wallet_send.respond", rpcId, response: rejected(error) });
}

// The wallet-send component.
//
// Its decisions depend on the rest of the node: whether the RPC is still
// pending, whether the chain and mempool still match an attempt's pins,
// which commitments the mempool already spends. A component sees its own
// State only, so it is told that as facts (`SendFacts`), which the parent
// computes as each reducer runs (`sendFacts` in `node.ts`). It owns its
// whole lifecycle otherwise: the pages and proofs it asks for, their
// deadlines, its retries. What it asks of the rest of the node leaves as an
// Output, which the parent lowers.

import {
  bugCondition,
  component,
  message,
  type Reply,
  type RequestId,
  type Timer,
  timerFired,
} from "causet";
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

/** The answer to a send that waited too long. */
export const TIMED_OUT = "timed out waiting for an answer";

/**
 * What a transition is told of the rest of the node, by Action: computed by
 * the parent, which can read it, just before the reducer runs. A plan or a
 * guard here also reads wallet send's own State, as it was before the
 * reducer: the reducer acts on it before it changes what it was read from.
 */
export type SendFacts =
  /** The Action depends on wallet send's own State only. */
  | { readonly kind: "none" }
  | { readonly kind: "start"; readonly plan: StartPlan }
  | {
      readonly kind: "page";
      readonly guard: CollectionGuard;
      /** The page's commitments the mempool already spends. */
      readonly spent: ReadonlySet<Commitment>;
    }
  | {
      readonly kind: "mempool_page";
      readonly guard: CollectionGuard;
      /** The page, read when the guard says to continue. */
      readonly chunk: ChunkResult | undefined;
    }
  | { readonly kind: "proved"; readonly rpcPending: boolean };

/**
 * How long a send waits for any one answer (a page, a proof, a hydration)
 * before it gives up: 30 s, in nanoseconds.
 */
export const ANSWER_TIMEOUT = 30_000_000_000;

// ---------------------------------------------------------------------------
// Its I/O: the UTXO database and the prover, each answering through the Event
// it is given a Reply for.

export interface Collected {
  readonly kind: "wallet_send.collected";
  readonly request: CollectRequest;
  readonly result: PageResult;
}

export const collected = message<Collected>("wallet_send.collected");

/** A proof's result: the transaction, or why the prover failed. */
export type ProofResult =
  | { readonly ok: true; readonly tx: SubmittedTx }
  | { readonly ok: false; readonly error: string };

export interface Proved {
  readonly kind: "wallet_send.proved";
  readonly requestId: RequestId;
  readonly rpcId: RpcId;
  readonly result: ProofResult;
}

export const proved = message<Proved>("wallet_send.proved");

export interface UtxoDb {
  collect(request: CollectRequest, reply: Reply<Collected>): void;
}

export interface Prover {
  prove(request: ProveRequest, reply: Reply<Proved>): void;
}

export interface SendServices {
  readonly db: UtxoDb;
  readonly prover: Prover;
  readonly timer: Timer;
}

export type WalletSendEffect =
  /** Read one persisted page. */
  | { readonly kind: "wallet_send.collect"; readonly request: CollectRequest }
  /** Build, sign and prove the transaction. */
  | { readonly kind: "wallet_send.prove"; readonly request: ProveRequest }
  | { readonly kind: "wallet_send.arm"; readonly deadline: RequestId };

export const walletSendEffect = message<WalletSendEffect>("wallet_send.effect");

export type WalletSendAction =
  | { readonly kind: "wallet_send.cancel"; readonly rpcId: RpcId }
  | { readonly kind: "wallet_send.start"; readonly rpcId: RpcId }
  /** The heartbeat: at most one mempool page continues, round robin. */
  | { readonly kind: "wallet_send.continue_scans" }
  | { readonly kind: "wallet_send.scan_mempool"; readonly request: MempoolRequest }
  | {
      readonly kind: "wallet_send.persisted_page";
      readonly request: CollectRequest;
      readonly result: PageResult;
    }
  | {
      readonly kind: "wallet_send.proved";
      readonly requestId: RequestId;
      readonly rpcId: RpcId;
      readonly result: ProofResult;
    }
  /** A deadline fired: if its send still waits on that answer, the send gives up. */
  | { readonly kind: "wallet_send.expired"; readonly deadline: RequestId }
  | { readonly kind: "wallet_send.rejected"; readonly rpcId: RpcId; readonly error: string };

export const walletSendAction = message<WalletSendAction>("wallet_send.action");

/** What wallet send asks of the rest of the node, in order. */
export type WalletSendOutput =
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
  readonly effects: WalletSendEffect[];
}

export const walletSend = component<WalletSendState, SendServices, SendFacts>()({
  name: "wallet_send",
  actions: walletSendAction,
  effects: walletSendEffect,
  outputs: walletSendOutput,
  readsFacts: true,
  // The checks on wallet send's own State; those that read the rest of the
  // node are the parent's, on the slot.
  isEnabled(state, action) {
    switch (action.kind) {
      case "wallet_send.cancel":
        return state.hasWork(action.rpcId);
      case "wallet_send.start":
      case "wallet_send.rejected":
        return state.canStart(action.rpcId);
      case "wallet_send.persisted_page":
        return state.isCollectingPersisted(action.request);
      case "wallet_send.scan_mempool":
        return state.isCollectingMempool(action.request);
      case "wallet_send.proved":
        return state.isProving(action.rpcId, action.requestId);
      case "wallet_send.continue_scans":
      case "wallet_send.expired":
        return true;
    }
  },
  reduce(ctx, action) {
    const state = ctx.state.clone();
    const emits: Emits = { outputs: [], actions: [], effects: [] };
    reduceInto(state, action, ctx.facts, emits, () => ctx.newRequest());
    ctx.set(state);
    for (const output of emits.outputs) ctx.emitOutput(output);
    for (const next of emits.actions) ctx.emitAction(next);
    for (const effect of emits.effects) ctx.emitEffect(effect);
  },
  handle(ctx, effect) {
    switch (effect.kind) {
      case "wallet_send.collect":
        ctx.service.db.collect(effect.request, ctx.reply(collected));
        return;
      case "wallet_send.prove":
        ctx.service.prover.prove(effect.request, ctx.reply(proved));
        return;
      case "wallet_send.arm":
        ctx.service.timer.after(ANSWER_TIMEOUT, ctx.reply(timerFired), effect.deadline);
        return;
    }
  },
  register(r) {
    r.event(collected, ({ request, result }, port) =>
      port.emitAction({ kind: "wallet_send.persisted_page", request, result }),
    );
    r.event(proved, (event, port) => port.emitAction(event));
    r.event(timerFired, (fired, port) =>
      port.emitAction({ kind: "wallet_send.expired", deadline: fired.request }),
    );
  },
});

/** The parent supplied another Action's facts. */
function mistold(action: WalletSendAction): void {
  bugCondition("wallet send was told another Action's facts", { action: action.kind });
}

function reduceInto(
  state: WalletSendState,
  action: WalletSendAction,
  facts: SendFacts,
  emits: Emits,
  newRequest: () => RequestId,
): void {
  const out = (output: WalletSendOutput): void => {
    emits.outputs.push(output);
  };
  /** Asks for a persisted page, and waits for it. */
  const collect = (request: CollectRequest): void => {
    const deadline = newRequest();
    state.awaitAnswer(deadline, request.rpcId, { kind: "page", attempt: request.requestId });
    emits.effects.push({ kind: "wallet_send.collect", request });
    emits.effects.push({ kind: "wallet_send.arm", deadline });
  };
  switch (action.kind) {
    case "wallet_send.cancel":
      if (state.cancel(action.rpcId)) {
        out({ kind: "wallet_send.hydration_forget", rpcId: action.rpcId });
      }
      return;
    case "wallet_send.start": {
      if (facts.kind !== "start") {
        mistold(action);
        return;
      }
      const { rpcId } = action;
      const { plan } = facts;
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
            collect(begun.request);
          } else {
            state.releaseOwner(rpcId);
            terminalRejection(emits, rpcId, begun.error);
          }
          return;
        }
      }
      return;
    }
    case "wallet_send.continue_scans": {
      const next = state.nextMempoolScanRequest();
      if (!next.ok) {
        bugCondition("wallet-send mempool scan readiness is inconsistent", {
          rpc_id: showRpc(next.rpcId),
        });
      } else if (next.request !== undefined) {
        emits.actions.push({ kind: "wallet_send.scan_mempool", request: next.request });
      }
      return;
    }
    case "wallet_send.persisted_page": {
      if (facts.kind !== "page") {
        mistold(action);
        return;
      }
      const { request, result } = action;
      const { guard, spent } = facts;
      state.answered({ kind: "page", attempt: request.requestId });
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
          collect(transition.request);
          return;
        case "scan_mempool":
          emits.actions.push({ kind: "wallet_send.scan_mempool", request: transition.request });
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
    case "wallet_send.scan_mempool": {
      if (facts.kind !== "mempool_page") {
        mistold(action);
        return;
      }
      const { request } = action;
      const { guard, chunk } = facts;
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
            emits.actions.push({ kind: "wallet_send.start", rpcId: request.rpcId });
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
        case "prove": {
          const prove = transition.request;
          const deadline = newRequest();
          state.awaitAnswer(deadline, prove.rpcId, { kind: "proof", attempt: prove.requestId });
          emits.effects.push({ kind: "wallet_send.prove", request: prove });
          emits.effects.push({ kind: "wallet_send.arm", deadline });
          return;
        }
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
    case "wallet_send.proved": {
      if (facts.kind !== "proved") {
        mistold(action);
        return;
      }
      const { requestId, rpcId, result } = action;
      state.answered({ kind: "proof", attempt: requestId });
      if (!state.finishProving(rpcId, requestId)) return;
      // A deliberate limitation: the owner is released once the work is
      // queued, before the mempool admits it.
      state.releaseOwner(rpcId);
      if (!facts.rpcPending) return;
      if (!result.ok) {
        terminalRejection(emits, rpcId, result.error);
        return;
      }
      out({ kind: "wallet_send.hydration_forget", rpcId });
      out({ kind: "wallet_send.submit", tx: result.tx });
      out({
        kind: "wallet_send.respond",
        rpcId,
        response: { queued: true, error: undefined, txId: result.tx.hash },
      });
      return;
    }
    case "wallet_send.expired": {
      const rpcId = state.expired(action.deadline);
      if (rpcId === undefined) return;
      state.cancel(rpcId);
      terminalRejection(emits, rpcId, TIMED_OUT);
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
        emits.actions.push({ kind: "wallet_send.start", rpcId });
      }
      return false;
  }
}

/** Ends the send with an error: hydration is forgotten, the RPC answered. */
function terminalRejection(emits: Emits, rpcId: RpcId, error: string): void {
  emits.outputs.push({ kind: "wallet_send.hydration_forget", rpcId });
  emits.outputs.push({ kind: "wallet_send.respond", rpcId, response: rejected(error) });
}

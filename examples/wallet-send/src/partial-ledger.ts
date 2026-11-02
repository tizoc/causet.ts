// Partial-ledger sync: the light node asks full peers for some leaves of the
// ledger, with proofs, and uses them without holding the whole ledger.
//
// Two parts share this component:
//
// - The probe lifecycle, shared by every consumer. A job is admitted (at
//   most one per peer, whatever its phase; at most `MAX_IN_FLIGHT`), then
//   goes `init` → `pending` (its request is out, under the network's request
//   ID) → `verify_pending` (answered, its proofs being checked). Four
//   identities are kept apart: the job ID, the peer, the network's request
//   ID and the exact request; a report that does not match all that apply is
//   stale. Every ending, success or failure, is a `ProbeResult` that keeps
//   the job's `Target`, and one exhaustive match on the target routes it
//   (`route`). On a disconnect, the peer's `init` and `pending` jobs fail;
//   `verify_pending` ones are kept, since the exchange is over and
//   verification needs no peer. Verification is the one wait nothing else
//   bounds, so it runs only for a result its consumer still waits for: an
//   answer that comes after is not verified, and a consumer that stops
//   waiting retires a job being verified for it.
// - Wallet-spend hydration, its one consumer here. When a send lacks funds in
//   what the node has stored, it picks candidates from the wallet cache
//   (UTXOs the wallet knows of, by leaf, not yet checked at the anchor root,
//   not spent in the mempool), probes a peer serving that root, records what
//   the probe proved in two stores, waits for both, in either order, and asks
//   for the send to be tried again. Each write names the hydration (its
//   query), so a cancelled hydration's acknowledgement cannot end the one
//   that replaced it; and a cache entry is held as checked only once the
//   store that makes it durable has acknowledged.
//
// The network is the `peers` sibling: requests leave as Outputs, its reports
// arrive as Actions from the root, which also passes in what this component
// cannot read (which peers serve the anchor root, which commitments the
// mempool spends, whether the send is still pending).

import { component, message, type Reply, RequestId, timerFired } from "causet";
import type { Commitment, Owner, Root, RpcId, Utxo } from "./domain.ts";
import { showRpc } from "./domain.ts";
import {
  covers,
  type IndexRef,
  type PeerAnswer,
  type ProbeRequest,
  type ProbeResponse,
  sameProbeRequest,
  type Verification,
  type Verified,
} from "./ledger.ts";
import type { NodeServices } from "./node.ts";
import { type PeerError, type PeerId, requestKey } from "./peers.ts";

/** At most this many probes at once. */
export const MAX_IN_FLIGHT = 4;
/** A hydration probes at most this many leaves. */
export const MAX_ITEMS = 64;
/**
 * How long a hydration waits before the send is tried again, when it could
 * not probe yet: 500 ms, in nanoseconds.
 */
export const RETRY_COOLDOWN = 500_000_000;

/** A probe job. */
export type JobId = RequestId;

/** Where a job's result goes: routing data, kept through every ending. */
export type Target = { readonly kind: "spend_hydration"; readonly rpcId: RpcId };

export type JobPhase =
  /** Admitted; the request is not out yet. */
  | { readonly kind: "init" }
  /** The request is out under the network's `requestId`. */
  | { readonly kind: "pending"; readonly requestId: RequestId }
  /** Answered; the proofs are being verified. */
  | { readonly kind: "verify_pending"; readonly requestId: RequestId };

const init: JobPhase = Object.freeze({ kind: "init" });

export interface Job {
  readonly id: JobId;
  readonly target: Target;
  readonly peer: PeerId;
  readonly request: ProbeRequest;
  readonly phase: JobPhase;
}

/** Why a probe failed. */
export type SyncError =
  /** Not admitted, or the peer could not take it: nothing was asked. */
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "disconnected" }
  | { readonly kind: "timeout" }
  /** The peer does not have the ledger at that root. */
  | { readonly kind: "unavailable" }
  /** The answer, or its verification, is not for this exchange. */
  | { readonly kind: "mismatch"; readonly reason: string }
  | { readonly kind: "bad_proof"; readonly reason: string }
  /** Answered after its consumer stopped waiting: not verified. */
  | { readonly kind: "abandoned" };

/** A sync error as the Rust port's `Debug` prints it: `Timeout`, `Mismatch("...")`. */
export function showSyncError(error: SyncError): string {
  switch (error.kind) {
    case "rejected":
      return `Rejected(${JSON.stringify(error.reason)})`;
    case "mismatch":
      return `Mismatch(${JSON.stringify(error.reason)})`;
    case "bad_proof":
      return `BadProof(${JSON.stringify(error.reason)})`;
    case "disconnected":
      return "Disconnected";
    case "timeout":
      return "Timeout";
    case "unavailable":
      return "Unavailable";
    case "abandoned":
      return "Abandoned";
  }
}

/** How a job ended. */
export interface ProbeResult {
  readonly job: JobId;
  readonly target: Target;
  readonly peer: PeerId;
  readonly request: ProbeRequest;
  readonly result:
    | { readonly ok: true; readonly verified: Verified }
    | { readonly ok: false; readonly error: SyncError };
}

/** A UTXO the wallet knows of, by leaf. */
export interface CacheEntry {
  readonly commitment: Commitment;
  readonly amount: number;
  /** The last root a probe checked it at, and whether it was there. */
  readonly checked: readonly [Root, boolean] | undefined;
}

export type Stage =
  | { readonly kind: "probing"; readonly job: JobId }
  /**
   * The probe's results are being stored: which stores have not acknowledged
   * yet, and the cache entries each one's acknowledgement marks as checked.
   * A leaf found is marked only once the partial store holds it: until then,
   * a later probe may find it again.
   */
  | {
      readonly kind: "storing";
      readonly awaitingPartial: boolean;
      readonly awaitingCache: boolean;
      readonly found: readonly IndexRef[];
      readonly missing: readonly IndexRef[];
    }
  /** Could not probe yet; the send is tried again when `retry` fires. */
  | { readonly kind: "waiting"; readonly retry: RequestId };

/** One send's hydration, from the query that began it to its end. */
export interface Hydration {
  /** Names this hydration to the root, which bounds it with a deadline. */
  readonly query: RequestId;
  readonly owner: Owner;
  readonly anchorRoot: Root;
  readonly stage: Stage;
}

/** Whether the hydration is probing with `job`. */
export function probingWith(h: Hydration | undefined, job: JobId): boolean {
  return h?.stage.kind === "probing" && h.stage.job.equals(job);
}

/**
 * Partial-ledger sync's State. The component changes a copy (`clone`) and
 * sets it; a job, a hydration or a cache entry inside it is replaced, never
 * changed in place.
 */
export class PartialLedgerState {
  /** The probe jobs, by their ID's key (`requestKey`). */
  readonly jobs: Map<string, Job>;
  /** What the wallet knows of, by owner, then by leaf. */
  readonly cache: Map<Owner, Map<number, CacheEntry>>;
  /**
   * Whether the wallet cache has been filled once. Until then, a send that
   * lacks funds waits rather than being rejected.
   */
  seeded: boolean;
  /** Sends that have probed since they last failed for good: one probe per send. */
  readonly attempted: Set<RpcId>;
  readonly hydrations: Map<RpcId, Hydration>;

  constructor(
    jobs = new Map<string, Job>(),
    cache = new Map<Owner, Map<number, CacheEntry>>(),
    seeded = false,
    attempted = new Set<RpcId>(),
    hydrations = new Map<RpcId, Hydration>(),
  ) {
    this.jobs = jobs;
    this.cache = cache;
    this.seeded = seeded;
    this.attempted = attempted;
    this.hydrations = hydrations;
  }

  clone(): PartialLedgerState {
    const cache = new Map<Owner, Map<number, CacheEntry>>();
    for (const [owner, entries] of this.cache) cache.set(owner, new Map(entries));
    return new PartialLedgerState(
      new Map(this.jobs),
      cache,
      this.seeded,
      new Set(this.attempted),
      new Map(this.hydrations),
    );
  }

  /** The jobs, in job ID order. */
  jobList(): Job[] {
    return [...this.jobs.values()].sort((a, b) => RequestId.compare(a.id, b.id));
  }

  job(id: JobId): Job | undefined {
    return this.jobs.get(requestKey(id));
  }

  hasJob(peer: PeerId): boolean {
    for (const job of this.jobs.values()) if (job.peer === peer) return true;
    return false;
  }

  /** The query of the send's current hydration. */
  hydrationQuery(rpcId: RpcId): RequestId | undefined {
    return this.hydrations.get(rpcId)?.query;
  }

  /** Forgotten: no hydration, and no probe counted against the send. */
  forgotten(rpcId: RpcId): boolean {
    return !this.attempted.has(rpcId) && !this.hydrations.has(rpcId);
  }

  /** The cache entries a probe has checked: `[root, leaf, commitment, present]`. */
  checked(): Array<readonly [Root, number, Commitment, boolean]> {
    const out: Array<readonly [Root, number, Commitment, boolean]> = [];
    for (const entries of this.cache.values()) {
      for (const [index, entry] of entries) {
        if (entry.checked !== undefined) {
          out.push([entry.checked[0], index, entry.commitment, entry.checked[1]]);
        }
      }
    }
    return out;
  }

  /** The invariants of the lifecycle and of hydration; what is wrong, if anything. */
  invariants(): string | undefined {
    const jobs = this.jobList();
    if (jobs.length > MAX_IN_FLIGHT) return `${jobs.length} jobs in flight`;
    const peers = new Set<PeerId>();
    for (const job of jobs) {
      if (peers.has(job.peer)) return `two jobs for PeerId(${job.peer})`;
      peers.add(job.peer);
    }
    // A job still out on the network can outlive its hydration, forgotten
    // since: the network ends it, and its result is a no-op. A job being
    // verified cannot: nothing else would end it.
    for (const job of jobs) {
      if (
        job.phase.kind === "verify_pending" &&
        !probingWith(this.hydrations.get(job.target.rpcId), job.id)
      ) {
        return `job ${job.id.toString()} is verified for no hydration`;
      }
    }
    for (const [rpcId, h] of [...this.hydrations].sort(([a], [b]) => a - b)) {
      switch (h.stage.kind) {
        case "probing": {
          const probe = this.job(h.stage.job);
          if (probe === undefined) {
            return `${showRpc(rpcId)} probes with job ${h.stage.job.toString()}, which is gone`;
          }
          if (probe.target.rpcId !== rpcId) {
            return `${showRpc(rpcId)} probes with another's job ${h.stage.job.toString()}`;
          }
          if (probe.request.root !== h.anchorRoot) return `${showRpc(rpcId)} probes another root`;
          break;
        }
        case "storing":
          if (!h.stage.awaitingPartial && !h.stage.awaitingCache) {
            return `${showRpc(rpcId)} stored but not retried`;
          }
          break;
        case "waiting":
          break;
      }
    }
    return undefined;
  }
}

/**
 * The candidates a hydration probes: the owner's cache entries not yet
 * checked at `root` and not spent in the mempool, the newest first, until
 * they cover `required`, at most `MAX_ITEMS`.
 */
export function candidates(
  state: PartialLedgerState,
  owner: Owner,
  root: Root,
  spent: ReadonlySet<Commitment>,
  required: number,
): IndexRef[] {
  const items: IndexRef[] = [];
  const entries = state.cache.get(owner);
  if (entries === undefined) return items;
  let total = 0;
  for (const index of [...entries.keys()].sort((a, b) => b - a)) {
    if (total >= required || items.length === MAX_ITEMS) break;
    const entry = entries.get(index) as CacheEntry;
    if (entry.checked?.[0] === root || spent.has(entry.commitment)) continue;
    total += entry.amount;
    items.push({ index, expected: entry.commitment });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Services: the proof verifier, and the two stores a hydration writes.

export interface VerifyDone {
  readonly kind: "ledger.verified";
  readonly job: JobId;
  readonly peer: PeerId;
  readonly requestId: RequestId;
  readonly request: ProbeRequest;
  readonly result: Verification;
}

export const verifyDone = message<VerifyDone>("ledger.verified");

/** A store's acknowledgement, naming the hydration whose write it was. */
export type Stored =
  /** The wallet cache's record of what the probe checked. */
  | {
      readonly kind: "ledger.cache_stored";
      readonly rpcId: RpcId;
      readonly query: RequestId;
      readonly root: Root;
      readonly ok: boolean;
    }
  /** The proved UTXOs, which the UTXO database reads. */
  | {
      readonly kind: "ledger.partial_stored";
      readonly rpcId: RpcId;
      readonly query: RequestId;
      readonly root: Root;
      readonly ok: boolean;
    };

export const stored = message<Stored>("ledger.stored");

export interface Verifier {
  /**
   * Verifies the response's proofs (`verifyResponse`), and answers with the
   * request's identities.
   */
  verify(
    job: JobId,
    peer: PeerId,
    requestId: RequestId,
    request: ProbeRequest,
    response: ProbeResponse,
    reply: Reply<VerifyDone>,
  ): void;
}

/**
 * Each write names the hydration it is for (`rpcId`, `query`), which its
 * acknowledgement carries back.
 */
export interface LedgerStores {
  storeCache(
    rpcId: RpcId,
    query: RequestId,
    root: Root,
    found: readonly number[],
    missing: readonly number[],
    reply: Reply<Stored>,
  ): void;
  storePartial(
    rpcId: RpcId,
    query: RequestId,
    root: Root,
    utxos: ReadonlyArray<readonly [number, Utxo]>,
    reply: Reply<Stored>,
  ): void;
}

// ---------------------------------------------------------------------------
// The component

export type PartialLedgerAction =
  /** A send lacks funds: hydrate, with what the root read for it. */
  | {
      readonly kind: "ledger.query";
      readonly rpcId: RpcId;
      readonly anchorRoot: Root;
      readonly selectionError: string;
      readonly owner: Owner;
      readonly required: number;
      readonly rpcPending: boolean;
      /** The connected peers serving the anchor root, longest connected first. */
      readonly serving: readonly PeerId[];
      /** The owner's cache entries the mempool spends. */
      readonly spent: ReadonlySet<Commitment>;
    }
  | { readonly kind: "ledger.forget"; readonly rpcId: RpcId }
  | { readonly kind: "ledger.retry_due"; readonly retry: RequestId }
  | {
      readonly kind: "ledger.cache_stored";
      readonly rpcId: RpcId;
      readonly query: RequestId;
      readonly root: Root;
      readonly ok: boolean;
    }
  | {
      readonly kind: "ledger.partial_stored";
      readonly rpcId: RpcId;
      readonly query: RequestId;
      readonly root: Root;
      readonly ok: boolean;
    }
  /** The world: UTXOs the wallet learns of, `[leaf, commitment, amount]`, and the end of seeding. */
  | {
      readonly kind: "ledger.wallet_seen";
      readonly owner: Owner;
      readonly entries: ReadonlyArray<readonly [number, Commitment, number]>;
    }
  | { readonly kind: "ledger.seeded" }
  /** The network's reports, lowered by the root. */
  | {
      readonly kind: "ledger.started";
      readonly job: JobId;
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly request: ProbeRequest;
    }
  | {
      readonly kind: "ledger.answered";
      readonly job: JobId;
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly answer: PeerAnswer;
    }
  | {
      readonly kind: "ledger.failed";
      readonly job: JobId;
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly error: PeerError;
    }
  | { readonly kind: "ledger.refused"; readonly job: JobId; readonly peer: PeerId }
  | { readonly kind: "ledger.peer_gone"; readonly peer: PeerId }
  | {
      readonly kind: "ledger.verified";
      readonly job: JobId;
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly request: ProbeRequest;
      readonly result: Verification;
    };

export const partialLedgerAction = message<PartialLedgerAction>("ledger.action");

export type PartialLedgerEffect =
  | {
      readonly kind: "ledger.verify";
      readonly job: JobId;
      readonly peer: PeerId;
      readonly requestId: RequestId;
      readonly request: ProbeRequest;
      readonly response: ProbeResponse;
    }
  | {
      readonly kind: "ledger.store_cache";
      readonly rpcId: RpcId;
      readonly query: RequestId;
      readonly root: Root;
      readonly found: readonly number[];
      readonly missing: readonly number[];
    }
  | {
      readonly kind: "ledger.store_partial";
      readonly rpcId: RpcId;
      readonly query: RequestId;
      readonly root: Root;
      readonly utxos: ReadonlyArray<readonly [number, Utxo]>;
    }
  | { readonly kind: "ledger.arm_retry"; readonly retry: RequestId };

export const partialLedgerEffect = message<PartialLedgerEffect>("ledger.effect");

export type PartialLedgerOutput =
  /** Send this probe to the peer. */
  | {
      readonly kind: "ledger.request";
      readonly job: JobId;
      readonly peer: PeerId;
      readonly request: ProbeRequest;
    }
  /** A hydration began for the send. */
  | { readonly kind: "ledger.syncing"; readonly rpcId: RpcId; readonly query: RequestId }
  /** The hydration ended: try the send again. */
  | { readonly kind: "ledger.retry"; readonly rpcId: RpcId }
  /** The hydration ended: reject the send. */
  | { readonly kind: "ledger.rejected"; readonly rpcId: RpcId; readonly error: string };

export const partialLedgerOutput = message<PartialLedgerOutput>("ledger.output");

/** What a reduction emits, in order, gathered while the State is changed. */
type Emit =
  | { readonly to: "output"; readonly output: PartialLedgerOutput }
  | { readonly to: "effect"; readonly effect: PartialLedgerEffect };

/** A reduction under way: the State being changed, what it emits, and request IDs. */
interface Run {
  readonly state: PartialLedgerState;
  readonly emits: Emit[];
  readonly newRequest: () => RequestId;
}

const output = (run: Run, o: PartialLedgerOutput): void => {
  run.emits.push({ to: "output", output: o });
};

const effect = (run: Run, e: PartialLedgerEffect): void => {
  run.emits.push({ to: "effect", effect: e });
};

export const partialLedgerSync = component<PartialLedgerState, NodeServices>()({
  name: "ledger",
  actions: partialLedgerAction,
  effects: partialLedgerEffect,
  outputs: partialLedgerOutput,
  reduce(ctx, action) {
    const run: Run = {
      state: ctx.state.clone(),
      emits: [],
      newRequest: () => ctx.newRequest(),
    };
    reduceInto(run, action);
    ctx.set(run.state);
    for (const emit of run.emits) {
      if (emit.to === "output") ctx.emitOutput(emit.output);
      else ctx.emitEffect(emit.effect);
    }
  },
  handle(ctx, e) {
    switch (e.kind) {
      case "ledger.verify":
        ctx.service.verifier.verify(
          e.job,
          e.peer,
          e.requestId,
          e.request,
          e.response,
          ctx.reply(verifyDone),
        );
        return;
      case "ledger.store_cache":
        ctx.service.stores.storeCache(
          e.rpcId,
          e.query,
          e.root,
          e.found,
          e.missing,
          ctx.reply(stored),
        );
        return;
      case "ledger.store_partial":
        ctx.service.stores.storePartial(e.rpcId, e.query, e.root, e.utxos, ctx.reply(stored));
        return;
      case "ledger.arm_retry":
        ctx.service.timer.after(RETRY_COOLDOWN, ctx.reply(timerFired), e.retry);
        return;
    }
  },
  register(r) {
    r.event(verifyDone, (event, port) => port.emitAction(event));
    r.event(stored, (event, port) => port.emitAction(event));
    r.event(timerFired, (fired, port) =>
      port.emitAction({ kind: "ledger.retry_due", retry: fired.request }),
    );
  },
});

function reduceInto(run: Run, action: PartialLedgerAction): void {
  const state = run.state;
  switch (action.kind) {
    case "ledger.query":
      plan(run, action);
      return;
    case "ledger.forget":
      forget(state, action.rpcId);
      return;
    case "ledger.retry_due": {
      for (const [rpcId, h] of [...state.hydrations].sort(([a], [b]) => a - b)) {
        if (h.stage.kind === "waiting" && h.stage.retry.equals(action.retry)) {
          state.hydrations.delete(rpcId);
          output(run, { kind: "ledger.retry", rpcId });
          return;
        }
      }
      return;
    }
    case "ledger.cache_stored":
    case "ledger.partial_stored":
      storedAck(run, action);
      return;
    case "ledger.wallet_seen": {
      // A leaf can hold another UTXO since: the newer one replaces what the
      // cache knew of it.
      const cache = state.cache.get(action.owner) ?? new Map<number, CacheEntry>();
      state.cache.set(action.owner, cache);
      for (const [index, commitment, amount] of action.entries) {
        if (cache.get(index)?.commitment !== commitment) {
          cache.set(index, { commitment, amount, checked: undefined });
        }
      }
      return;
    }
    case "ledger.seeded":
      state.seeded = true;
      return;
    case "ledger.started": {
      const pending = state.job(action.job);
      if (
        pending !== undefined &&
        pending.phase.kind === "init" &&
        pending.peer === action.peer &&
        sameProbeRequest(pending.request, action.request)
      ) {
        state.jobs.set(requestKey(action.job), {
          ...pending,
          phase: { kind: "pending", requestId: action.requestId },
        });
      }
      return;
    }
    case "ledger.answered": {
      const { job, peer, requestId, answer } = action;
      const pending = current(state, job, peer, requestId);
      if (pending === undefined) return;
      const request = pending.request;
      // Verification is the one wait nothing else bounds: it is started only
      // for a result someone still waits for.
      if (!awaited(state, job, pending.target)) {
        finish(run, job, { ok: false, error: { kind: "abandoned" } });
        return;
      }
      if (answer.kind === "unavailable") {
        finish(run, job, { ok: false, error: { kind: "unavailable" } });
        return;
      }
      const uncovered = covers(request, answer.response);
      if (uncovered !== undefined) {
        finish(run, job, { ok: false, error: { kind: "mismatch", reason: uncovered } });
        return;
      }
      state.jobs.set(requestKey(job), { ...pending, phase: { kind: "verify_pending", requestId } });
      effect(run, {
        kind: "ledger.verify",
        job,
        peer,
        requestId,
        request,
        response: answer.response,
      });
      return;
    }
    case "ledger.failed": {
      const { job, peer, requestId, error } = action;
      if (current(state, job, peer, requestId) !== undefined) {
        finish(run, job, { ok: false, error: { kind: error } });
      }
      return;
    }
    case "ledger.refused": {
      const j = state.job(action.job);
      if (j !== undefined && j.phase.kind === "init" && j.peer === action.peer) {
        const error: SyncError = { kind: "rejected", reason: "the peer cannot take a request" };
        finish(run, action.job, { ok: false, error });
      }
      return;
    }
    case "ledger.peer_gone": {
      // The exchange of a job verifying is over: it stays.
      const gone = state
        .jobList()
        .filter((j) => j.peer === action.peer && j.phase.kind !== "verify_pending");
      for (const j of gone) finish(run, j.id, { ok: false, error: { kind: "disconnected" } });
      return;
    }
    case "ledger.verified": {
      const { job, peer, requestId, request, result } = action;
      const pending = state.job(job);
      if (pending === undefined) return;
      const matches =
        pending.phase.kind === "verify_pending" &&
        pending.phase.requestId.equals(requestId) &&
        pending.peer === peer &&
        sameProbeRequest(pending.request, request);
      if (!matches) {
        const error: SyncError = {
          kind: "mismatch",
          reason: "a verification for another exchange",
        };
        finish(run, job, { ok: false, error });
      } else if (result.ok) {
        finish(run, job, { ok: true, verified: result.verified });
      } else {
        finish(run, job, { ok: false, error: { kind: "bad_proof", reason: result.error } });
      }
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// The lifecycle

/** The job, if it is `pending` under exactly this peer and request ID. */
function current(
  state: PartialLedgerState,
  job: JobId,
  peer: PeerId,
  requestId: RequestId,
): Job | undefined {
  const j = state.job(job);
  if (j === undefined || j.peer !== peer) return undefined;
  return j.phase.kind === "pending" && j.phase.requestId.equals(requestId) ? j : undefined;
}

/** Admits a job, or ends it at once with `rejected`. */
function start(run: Run, probe: Job, serving: readonly PeerId[]): void {
  const state = run.state;
  let refused: string | undefined;
  if (state.job(probe.id) !== undefined) refused = "duplicate job ID";
  else if (state.jobs.size >= MAX_IN_FLIGHT) refused = "probes in flight at the limit";
  else if (state.hasJob(probe.peer)) refused = "the peer already has a job";
  else if (!serving.includes(probe.peer)) refused = "the peer cannot take a request";
  if (refused !== undefined) {
    route(run, {
      job: probe.id,
      target: probe.target,
      peer: probe.peer,
      request: probe.request,
      result: { ok: false, error: { kind: "rejected", reason: refused } },
    });
    return;
  }
  output(run, { kind: "ledger.request", job: probe.id, peer: probe.peer, request: probe.request });
  state.jobs.set(requestKey(probe.id), { ...probe, phase: init });
}

/** Ends a job and routes its result. */
function finish(run: Run, job: JobId, result: ProbeResult["result"]): void {
  const probe = run.state.job(job);
  if (probe === undefined) return;
  run.state.jobs.delete(requestKey(job));
  route(run, { job, target: probe.target, peer: probe.peer, request: probe.request, result });
}

/** Whether the job's consumer still waits for its result. */
function awaited(state: PartialLedgerState, job: JobId, target: Target): boolean {
  switch (target.kind) {
    case "spend_hydration":
      return probingWith(state.hydrations.get(target.rpcId), job);
  }
}

/** The one place a result picks its consumer. */
function route(run: Run, result: ProbeResult): void {
  switch (result.target.kind) {
    case "spend_hydration":
      probed(run, result.target.rpcId, result);
      return;
  }
}

// ---------------------------------------------------------------------------
// Wallet-spend hydration

function plan(run: Run, query: Extract<PartialLedgerAction, { kind: "ledger.query" }>): void {
  const state = run.state;
  const { rpcId, anchorRoot, selectionError, owner, required, rpcPending, serving, spent } = query;
  if (!rpcPending) {
    forget(state, rpcId);
    return;
  }
  // One probe per send at a time: while one is out or being stored, its
  // result decides.
  const ongoing = state.hydrations.get(rpcId);
  if (ongoing !== undefined && ongoing.stage.kind !== "waiting") return;
  const items = candidates(state, owner, anchorRoot, spent, required);
  const peer = serving.find((p) => !state.hasJob(p));
  const canProbe = items.length > 0 && peer !== undefined && !state.attempted.has(rpcId);
  if (!canProbe && state.seeded) {
    state.hydrations.delete(rpcId);
    output(run, { kind: "ledger.rejected", rpcId, error: selectionError });
    return;
  }
  // A hydration already waiting goes on under its query.
  let q: RequestId;
  if (ongoing !== undefined) {
    q = ongoing.query;
  } else {
    q = run.newRequest();
    output(run, { kind: "ledger.syncing", rpcId, query: q });
  }
  const job = run.newRequest();
  const hydration: Hydration = { query: q, owner, anchorRoot, stage: { kind: "probing", job } };
  if (peer === undefined || !canProbe) {
    wait(run, rpcId, hydration);
    return;
  }
  state.attempted.add(rpcId);
  state.hydrations.set(rpcId, hydration);
  const probe: Job = {
    id: job,
    target: { kind: "spend_hydration", rpcId },
    peer,
    request: { root: anchorRoot, items },
    phase: init,
  };
  start(run, probe, serving);
}

/**
 * The send's hydration ends unfinished, and its probe with it if it is being
 * verified: the network ends a probe still out on it, but nothing would end
 * a verification whose answer is lost, and the job would hold its peer and a
 * place in flight for good.
 */
function forget(state: PartialLedgerState, rpcId: RpcId): void {
  state.attempted.delete(rpcId);
  const h = state.hydrations.get(rpcId);
  state.hydrations.delete(rpcId);
  if (h?.stage.kind === "probing" && state.job(h.stage.job)?.phase.kind === "verify_pending") {
    state.jobs.delete(requestKey(h.stage.job));
  }
}

/** Waits `RETRY_COOLDOWN`, then has the send tried again. */
function wait(run: Run, rpcId: RpcId, hydration: Hydration): void {
  const retry = run.newRequest();
  run.state.hydrations.set(rpcId, { ...hydration, stage: { kind: "waiting", retry } });
  effect(run, { kind: "ledger.arm_retry", retry });
}

/** A hydration's probe ended. */
function probed(run: Run, rpcId: RpcId, result: ProbeResult): void {
  const state = run.state;
  const h = state.hydrations.get(rpcId);
  if (h === undefined || !probingWith(h, result.job)) return;
  const r = result.result;
  if (!r.ok) {
    // Nothing was asked: the probe does not count, and the send waits.
    if (r.error.kind === "rejected") {
      state.attempted.delete(rpcId);
      wait(run, rpcId, h);
      return;
    }
    state.hydrations.delete(rpcId);
    output(run, {
      kind: "ledger.rejected",
      rpcId,
      error: `hydration probe failed: ${showSyncError(r.error)}`,
    });
    return;
  }
  const verified = r.verified;
  const root = verified.root;
  const foundAt = new Set(verified.found.map(([index]) => index));
  const found = result.request.items.filter((item) => foundAt.has(item.index));
  const missing = result.request.items.filter((item) => !foundAt.has(item.index));
  const awaitingPartial = verified.found.length > 0;
  state.hydrations.set(rpcId, {
    ...h,
    stage: { kind: "storing", awaitingPartial, awaitingCache: true, found, missing },
  });
  effect(run, {
    kind: "ledger.store_cache",
    rpcId,
    query: h.query,
    root,
    found: [...foundAt].sort((a, b) => a - b),
    missing: verified.missing,
  });
  if (awaitingPartial) {
    effect(run, {
      kind: "ledger.store_partial",
      rpcId,
      query: h.query,
      root,
      utxos: verified.found,
    });
  }
}

/**
 * A store acknowledged a write of the send's current hydration (one of an
 * earlier hydration, cancelled since, is stale). Its success marks the cache
 * entries it makes durable; once both stores have, the send is tried again.
 * A failure rejects it.
 */
function storedAck(
  run: Run,
  ack: Extract<PartialLedgerAction, { kind: "ledger.cache_stored" | "ledger.partial_stored" }>,
): void {
  const state = run.state;
  const { rpcId, query, root, ok } = ack;
  const cacheStore = ack.kind === "ledger.cache_stored";
  const h = state.hydrations.get(rpcId);
  if (h === undefined || h.stage.kind !== "storing") return;
  const stage = h.stage;
  const awaiting = cacheStore ? stage.awaitingCache : stage.awaitingPartial;
  if (!h.query.equals(query) || h.anchorRoot !== root || !awaiting) return;
  if (!ok) {
    state.hydrations.delete(rpcId);
    const error = cacheStore
      ? "hydration: storing the wallet cache failed"
      : "hydration: storing the proved UTXOs failed";
    output(run, { kind: "ledger.rejected", rpcId, error });
    return;
  }
  const marks = cacheStore ? stage.missing : stage.found;
  const present = !cacheStore;
  const next = cacheStore
    ? { ...stage, awaitingCache: false, missing: [] }
    : { ...stage, awaitingPartial: false, found: [] };
  const done = !next.awaitingPartial && !next.awaitingCache;
  const entries = state.cache.get(h.owner) ?? new Map<number, CacheEntry>();
  state.cache.set(h.owner, entries);
  for (const item of marks) {
    const entry = entries.get(item.index);
    if (entry !== undefined && entry.commitment === item.expected) {
      entries.set(item.index, { ...entry, checked: [root, present] });
    }
  }
  if (!done) {
    state.hydrations.set(rpcId, { ...h, stage: next });
    return;
  }
  state.hydrations.delete(rpcId);
  output(run, { kind: "ledger.retry", rpcId });
}

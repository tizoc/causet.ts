// Wallet send's lifecycle State and its transitions. A request ID is
// causet's `RequestId`, made by the reducer (`ctx.newRequest()`) rather than
// a counter kept in State, so it also tells two runs of the node apart.
//
// The State is a class whose transitions change it in place; the component
// changes a copy (`clone`) and sets it, so a State once set is never changed
// again. A collection inside it is replaced, never changed, so a copy shares
// them.

import { Pending, RequestId } from "causet";
import {
  BASE_TOKEN,
  type Commitment,
  keyUtxoAmountError,
  MAX_INPUTS,
  type Owner,
  type Root,
  type RpcId,
  type SendRequest,
  sameRequest,
  showCommitment,
  showOwner,
  showRpc,
  type Utxo,
} from "./domain.ts";
import { type OwnedOutputsChunk, type OwnedOutputsCursor, sameCursor } from "./mempool.ts";

export const OWNER_MAX_SCAN_POSITIONS = 4_096;
export const OWNER_MAX_MATCHES = 32;
export const MEMPOOL_MAX_SCAN_POSITIONS = 32;
export const MEMPOOL_MAX_MATCHES = 32;

/** A snapshot- and cursor-pinned request for one bounded persisted page. */
export interface CollectRequest {
  readonly requestId: RequestId;
  readonly rpcId: RpcId;
  readonly chunkSeq: number;
  readonly anchorRoot: Root;
  readonly owner: Owner;
  readonly nextIndex: number;
  readonly maxScanPositions: number;
  readonly maxMatches: number;
  readonly mempoolCursor: OwnedOutputsCursor;
}

export function sameCollectRequest(a: CollectRequest, b: CollectRequest): boolean {
  return (
    a.requestId.equals(b.requestId) &&
    a.rpcId === b.rpcId &&
    a.chunkSeq === b.chunkSeq &&
    a.anchorRoot === b.anchorRoot &&
    a.owner === b.owner &&
    a.nextIndex === b.nextIndex &&
    a.maxScanPositions === b.maxScanPositions &&
    a.maxMatches === b.maxMatches &&
    sameCursor(a.mempoolCursor, b.mempoolCursor)
  );
}

/** One persisted page, as the UTXO database answers it. */
export interface OwnedUtxosChunk {
  readonly utxos: ReadonlyArray<readonly [Commitment, Utxo]>;
  readonly frontierExclusive: number;
  readonly nextIndex: number;
  readonly complete: boolean;
  readonly scannedPositions: number;
}

/** A page, or why the database could not read one. */
export type PageResult =
  | { readonly ok: true; readonly chunk: OwnedUtxosChunk }
  | { readonly ok: false; readonly error: string };

/** A correlated request for one bounded mempool page. */
export interface MempoolRequest {
  readonly requestId: RequestId;
  readonly rpcId: RpcId;
  readonly chunkSeq: number;
  readonly anchorRoot: Root;
  readonly cursor: OwnedOutputsCursor;
  readonly maxScanPositions: number;
  readonly maxMatches: number;
}

export function sameMempoolRequest(a: MempoolRequest, b: MempoolRequest): boolean {
  return (
    a.requestId.equals(b.requestId) &&
    a.rpcId === b.rpcId &&
    a.chunkSeq === b.chunkSeq &&
    a.anchorRoot === b.anchorRoot &&
    sameCursor(a.cursor, b.cursor) &&
    a.maxScanPositions === b.maxScanPositions &&
    a.maxMatches === b.maxMatches
  );
}

/** What proving needs, self-contained. */
export interface ProveRequest {
  readonly requestId: RequestId;
  readonly rpcId: RpcId;
  readonly anchorRoot: Root;
  readonly timestampMs: number;
  readonly req: SendRequest;
  readonly availableUtxos: ReadonlyArray<readonly [Commitment, Utxo]>;
}

type CollectionSource =
  | { readonly kind: "persisted"; readonly chunkSeq: number; readonly nextIndex: number }
  | { readonly kind: "mempool"; readonly chunkSeq: number };

interface Collection {
  readonly requestId: RequestId;
  readonly anchorRoot: Root;
  readonly timestampMs: number;
  readonly req: SendRequest;
  readonly selector: InputSelector;
  readonly mempoolCursor: OwnedOutputsCursor;
  readonly source: CollectionSource;
}

/**
 * Selects base-currency inputs incrementally: the largest candidates, in
 * stable descending order, at most `MAX_INPUTS` of them. A selector is
 * changed only while its collection is being replaced: `copy` first.
 */
class InputSelector {
  readonly required: number;
  eligibleTotal: number;
  candidates: Array<readonly [Commitment, Utxo]>;

  private constructor(
    required: number,
    eligibleTotal: number,
    candidates: Array<readonly [Commitment, Utxo]>,
  ) {
    this.required = required;
    this.eligibleTotal = eligibleTotal;
    this.candidates = candidates;
  }

  static create(amount: number, fee: number): InputSelector | string {
    if (amount === 0) return "amount must be greater than zero";
    return new InputSelector(amount + fee, 0, []);
  }

  copy(): InputSelector {
    return new InputSelector(this.required, this.eligibleTotal, [...this.candidates]);
  }

  /** Considers one UTXO; the error when it breaks the spendable invariant. */
  consider(commitment: Commitment, utxo: Utxo): string | undefined {
    if (utxo.recipient.kind !== "key") return undefined;
    const error = keyUtxoAmountError(utxo);
    if (error !== undefined) {
      return `owned utxo ${showCommitment(commitment)} violates spendable single-asset invariant: ${error}`;
    }
    if (utxo.token !== BASE_TOKEN || utxo.data !== 0) return undefined;
    this.eligibleTotal += utxo.amount;
    // After every candidate at least as large: equal amounts keep their order.
    let insertAt = 0;
    let high = this.candidates.length;
    while (insertAt < high) {
      const mid = (insertAt + high) >>> 1;
      if ((this.candidates[mid] as readonly [Commitment, Utxo])[1].amount >= utxo.amount) {
        insertAt = mid + 1;
      } else {
        high = mid;
      }
    }
    if (insertAt >= MAX_INPUTS) return undefined;
    this.candidates.splice(insertAt, 0, [commitment, utxo]);
    if (this.candidates.length > MAX_INPUTS) this.candidates.pop();
    return undefined;
  }

  /** The inputs, or why they cannot pay. */
  finish():
    | { readonly ok: true; readonly inputs: ReadonlyArray<readonly [Commitment, Utxo]> }
    | { readonly ok: false; readonly error: string } {
    let retainedTotal = 0;
    for (const [, utxo] of this.candidates) {
      retainedTotal += utxo.amount;
      if (retainedTotal >= this.required) return { ok: true, inputs: this.candidates };
    }
    if (this.eligibleTotal < this.required) {
      return {
        ok: false,
        error: `insufficient base funds (have=${this.eligibleTotal}, need=${this.required})`,
      };
    }
    return {
      ok: false,
      error: `transfer requires more than ${MAX_INPUTS} inputs but hard max is ${MAX_INPUTS}`,
    };
  }

  /** As JSON-ready data. */
  toJSON(): unknown {
    return {
      required: this.required,
      eligibleTotal: this.eligibleTotal,
      candidates: this.candidates.map(([c, u]) => [String(c), u]),
    };
  }

  static fromJSON(data: {
    required: number;
    eligibleTotal: number;
    candidates: Array<[string, Utxo]>;
  }): InputSelector {
    return new InputSelector(
      data.required,
      data.eligibleTotal,
      data.candidates.map(([c, u]) => [BigInt(c), u] as const),
    );
  }
}

type Phase =
  | { readonly kind: "collecting"; readonly collection: Collection }
  | { readonly kind: "proving"; readonly requestId: RequestId };

/** What follows a persisted page. */
export type PersistedTransition =
  | { readonly kind: "collect"; readonly request: CollectRequest }
  | { readonly kind: "scan_mempool"; readonly request: MempoolRequest }
  | { readonly kind: "hydrate"; readonly anchorRoot: Root; readonly selectionError: string };

/** What follows a mempool page. */
export type MempoolTransition =
  | { readonly kind: "continue" }
  | { readonly kind: "prove"; readonly request: ProveRequest }
  | { readonly kind: "hydrate"; readonly anchorRoot: Root; readonly selectionError: string };

/** The next mempool scan, none, or the RPC whose readiness is inconsistent. */
export type NextScan =
  | { readonly ok: true; readonly request: MempoolRequest | undefined }
  | { readonly ok: false; readonly rpcId: RpcId };

/** Which answer a send waits for, by the attempt it answers. */
export type Answer =
  /** The next persisted page of a collection attempt. */
  | { readonly kind: "page"; readonly attempt: RequestId }
  /** The proof of an attempt. */
  | { readonly kind: "proof"; readonly attempt: RequestId };

/** An answer a send waits for. */
export interface Awaited {
  readonly rpcId: RpcId;
  readonly answer: Answer;
}

/** Deterministic correlation for the asynchronous wallet-send lifecycle. */
export class WalletSendState {
  #pending: Map<RpcId, Phase>;
  #ownerByRpc: Map<RpcId, Owner>;
  #rpcByOwner: Map<Owner, RpcId>;
  #mempoolScanReady: Set<RpcId>;
  #lastMempoolScanRpc: RpcId | undefined;
  /**
   * A deadline for every page and proof out, by the deadline's own ID: armed
   * with the request, cleared by its answer or with the work.
   */
  #deadlines: Pending<Awaited>;

  private constructor(
    pending: Map<RpcId, Phase>,
    ownerByRpc: Map<RpcId, Owner>,
    rpcByOwner: Map<Owner, RpcId>,
    mempoolScanReady: Set<RpcId>,
    lastMempoolScanRpc: RpcId | undefined,
    deadlines: Pending<Awaited>,
  ) {
    this.#pending = pending;
    this.#ownerByRpc = ownerByRpc;
    this.#rpcByOwner = rpcByOwner;
    this.#mempoolScanReady = mempoolScanReady;
    this.#lastMempoolScanRpc = lastMempoolScanRpc;
    this.#deadlines = deadlines;
  }

  static empty(): WalletSendState {
    return new WalletSendState(
      new Map(),
      new Map(),
      new Map(),
      new Set(),
      undefined,
      Pending.empty(),
    );
  }

  /** A copy to change: collections are shared, never changed in place. */
  clone(): WalletSendState {
    return new WalletSendState(
      new Map(this.#pending),
      new Map(this.#ownerByRpc),
      new Map(this.#rpcByOwner),
      new Set(this.#mempoolScanReady),
      this.#lastMempoolScanRpc,
      this.#deadlines,
    );
  }

  hasWork(rpcId: RpcId): boolean {
    return this.#pending.has(rpcId) || this.#ownerByRpc.has(rpcId);
  }

  ownerIsAvailable(rpcId: RpcId, owner: Owner): boolean {
    const reserved = this.#rpcByOwner.get(owner);
    return reserved === undefined || reserved === rpcId;
  }

  reserveOwner(rpcId: RpcId, owner: Owner): boolean {
    if (!this.ownerIsAvailable(rpcId, owner)) return false;
    const previous = this.#ownerByRpc.get(rpcId);
    this.#ownerByRpc.set(rpcId, owner);
    if (previous !== undefined && previous !== owner) this.#rpcByOwner.delete(previous);
    this.#rpcByOwner.set(owner, rpcId);
    return true;
  }

  releaseOwner(rpcId: RpcId): void {
    const owner = this.#ownerByRpc.get(rpcId);
    if (owner === undefined) return;
    this.#ownerByRpc.delete(rpcId);
    if (this.#rpcByOwner.get(owner) === rpcId) this.#rpcByOwner.delete(owner);
  }

  canStart(rpcId: RpcId): boolean {
    return !this.#pending.has(rpcId);
  }

  /** Begins collecting: the first page's request, or why the send cannot start. */
  beginCollecting(
    requestId: RequestId,
    rpcId: RpcId,
    anchorRoot: Root,
    timestampMs: number,
    req: SendRequest,
    mempoolCursor: OwnedOutputsCursor,
  ):
    | { readonly ok: true; readonly request: CollectRequest }
    | { readonly ok: false; readonly error: string } {
    this.#mempoolScanReady.delete(rpcId);
    if (mempoolCursor.owner !== req.from) {
      return { ok: false, error: "wallet-send mempool cursor owner mismatch" };
    }
    const selector = InputSelector.create(req.amount, req.fee ?? 0);
    if (typeof selector === "string") return { ok: false, error: selector };
    const collection: Collection = {
      requestId,
      anchorRoot,
      timestampMs,
      req,
      selector,
      mempoolCursor,
      source: { kind: "persisted", chunkSeq: 0, nextIndex: 0 },
    };
    const request = persistedRequest(rpcId, collection);
    if (request === undefined) {
      return { ok: false, error: "wallet-send persisted collection phase missing" };
    }
    this.#pending.set(rpcId, { kind: "collecting", collection });
    return { ok: true, request };
  }

  #collectingIn(rpcId: RpcId): Collection | undefined {
    const phase = this.#pending.get(rpcId);
    return phase?.kind === "collecting" ? phase.collection : undefined;
  }

  isCollectingPersisted(request: CollectRequest): boolean {
    const collection = this.#collectingIn(request.rpcId);
    if (collection === undefined || collection.source.kind !== "persisted") return false;
    const current = persistedRequest(request.rpcId, collection);
    return current !== undefined && sameCollectRequest(current, request);
  }

  isCollectingMempool(request: MempoolRequest): boolean {
    const collection = this.#collectingIn(request.rpcId);
    if (collection === undefined || collection.source.kind !== "mempool") return false;
    const current = mempoolRequest(request.rpcId, collection);
    return current !== undefined && sameMempoolRequest(current, request);
  }

  collectionMatchesRpcRequest(rpcId: RpcId, requestId: RequestId, current: SendRequest): boolean {
    const collection = this.#collection(rpcId, requestId);
    return collection !== undefined && sameRequest(collection.req, current);
  }

  collectionPins(
    rpcId: RpcId,
    requestId: RequestId,
  ): readonly [Root, OwnedOutputsCursor] | undefined {
    const collection = this.#collection(rpcId, requestId);
    return collection === undefined ? undefined : [collection.anchorRoot, collection.mempoolCursor];
  }

  /**
   * The next owner whose mempool scan continues, round robin; not ok when
   * readiness names an RPC that is not collecting from the mempool.
   */
  nextMempoolScanRequest(): NextScan {
    const rpcId = this.#nextMempoolScanRpc();
    if (rpcId === undefined) return { ok: true, request: undefined };
    const collection = this.#collectingIn(rpcId);
    const request = collection === undefined ? undefined : mempoolRequest(rpcId, collection);
    return request === undefined ? { ok: false, rpcId } : { ok: true, request };
  }

  #nextMempoolScanRpc(): RpcId | undefined {
    let first: RpcId | undefined;
    let afterLast: RpcId | undefined;
    const last = this.#lastMempoolScanRpc;
    for (const rpcId of this.#mempoolScanReady) {
      if (first === undefined || rpcId < first) first = rpcId;
      if (last !== undefined && rpcId > last && (afterLast === undefined || rpcId < afterLast)) {
        afterLast = rpcId;
      }
    }
    return afterLast ?? first;
  }

  applyPersistedChunk(
    request: CollectRequest,
    result: PageResult,
    spent: ReadonlySet<Commitment>,
  ): PersistedTransition | undefined {
    const current = this.#collectingIn(request.rpcId);
    if (current === undefined) return undefined;
    const expected = persistedRequest(request.rpcId, current);
    if (expected === undefined || !sameCollectRequest(expected, request)) return undefined;
    const selector = current.selector.copy();
    let collection: Collection = { ...current, selector };
    // The collection leaves `pending` while a page is applied, and comes
    // back only on the paths that go on with it.
    this.#pending.delete(request.rpcId);
    const hydrate = (selectionError: string): PersistedTransition => {
      this.#mempoolScanReady.delete(request.rpcId);
      return { kind: "hydrate", anchorRoot: collection.anchorRoot, selectionError };
    };
    if (result.ok) {
      const chunk = result.chunk;
      const invalid = validatePersistedChunk(request, chunk);
      if (invalid !== undefined) return hydrate(invalid);
      for (const [c, utxo] of chunk.utxos) {
        if (spent.has(c)) continue;
        const error = selector.consider(c, utxo);
        if (error !== undefined) return hydrate(error);
      }
      if (!chunk.complete) {
        collection = {
          ...collection,
          source: { kind: "persisted", chunkSeq: request.chunkSeq + 1, nextIndex: chunk.nextIndex },
        };
        const next = persistedRequest(request.rpcId, collection);
        if (next === undefined) {
          return {
            kind: "hydrate",
            anchorRoot: collection.anchorRoot,
            selectionError: "wallet-send persisted collection phase missing",
          };
        }
        this.#pending.set(request.rpcId, { kind: "collecting", collection });
        return { kind: "collect", request: next };
      }
    }
    // Complete, or a failed read: go on with the candidates so far, from the
    // mempool.
    collection = { ...collection, source: { kind: "mempool", chunkSeq: request.chunkSeq + 1 } };
    this.#mempoolScanReady.add(request.rpcId);
    const next = mempoolRequest(request.rpcId, collection);
    if (next === undefined) return hydrate("wallet-send mempool collection phase missing");
    this.#pending.set(request.rpcId, { kind: "collecting", collection });
    return { kind: "scan_mempool", request: next };
  }

  applyMempoolChunk(
    request: MempoolRequest,
    chunk: OwnedOutputsChunk,
  ): MempoolTransition | undefined {
    const current = this.#collectingIn(request.rpcId);
    if (current === undefined) return undefined;
    const expected = mempoolRequest(request.rpcId, current);
    if (expected === undefined || !sameMempoolRequest(expected, request)) return undefined;
    const selector = current.selector.copy();
    let collection: Collection = { ...current, selector };
    this.#pending.delete(request.rpcId);
    const hydrate = (selectionError: string): MempoolTransition => {
      this.#mempoolScanReady.delete(request.rpcId);
      return { kind: "hydrate", anchorRoot: collection.anchorRoot, selectionError };
    };
    if (
      chunk.items.length > request.maxMatches ||
      chunk.scannedPositions > request.maxScanPositions ||
      chunk.items.length > chunk.scannedPositions
    ) {
      return hydrate("invalid wallet-send mempool UTXO chunk bounds");
    }
    this.#lastMempoolScanRpc = request.rpcId;
    for (const [c, utxo] of chunk.items) {
      const error = selector.consider(c, utxo);
      if (error !== undefined) return hydrate(error);
    }
    if (chunk.next !== undefined) {
      if (
        sameCursor(chunk.next, collection.mempoolCursor) ||
        chunk.next.owner !== collection.req.from
      ) {
        return hydrate("invalid wallet-send mempool UTXO cursor progress");
      }
      collection = {
        ...collection,
        mempoolCursor: chunk.next,
        source: { kind: "mempool", chunkSeq: request.chunkSeq + 1 },
      };
      this.#pending.set(request.rpcId, { kind: "collecting", collection });
      return { kind: "continue" };
    }
    const finished = selector.finish();
    if (!finished.ok) return hydrate(finished.error);
    const prove: ProveRequest = {
      requestId: collection.requestId,
      rpcId: request.rpcId,
      anchorRoot: collection.anchorRoot,
      timestampMs: collection.timestampMs,
      req: collection.req,
      availableUtxos: finished.inputs,
    };
    this.#pending.set(request.rpcId, { kind: "proving", requestId: prove.requestId });
    this.#mempoolScanReady.delete(request.rpcId);
    return { kind: "prove", request: prove };
  }

  finishCollecting(rpcId: RpcId, requestId: RequestId): boolean {
    if (this.#collection(rpcId, requestId) === undefined) return false;
    this.#pending.delete(rpcId);
    this.#mempoolScanReady.delete(rpcId);
    return true;
  }

  isProving(rpcId: RpcId, requestId: RequestId): boolean {
    const phase = this.#pending.get(rpcId);
    return phase?.kind === "proving" && phase.requestId.equals(requestId);
  }

  finishProving(rpcId: RpcId, requestId: RequestId): boolean {
    if (!this.isProving(rpcId, requestId)) return false;
    this.#pending.delete(rpcId);
    this.#mempoolScanReady.delete(rpcId);
    return true;
  }

  /** `rpcId` now waits for `answer`, until `deadline`. */
  awaitAnswer(deadline: RequestId, rpcId: RpcId, answer: Answer): void {
    this.#deadlines = this.#deadlines.add(deadline, { rpcId, answer });
  }

  /** An awaited answer came: its deadline goes, and fires stale. */
  answered(answer: Answer): void {
    this.#deadlines = this.#deadlines.retain(
      (_, a) => a.answer.kind !== answer.kind || !a.answer.attempt.equals(answer.attempt),
    );
  }

  /**
   * A deadline fired: the send that still waits on its answer, if any.
   * `undefined` if the answer came in time, or its attempt has ended since.
   */
  expired(deadline: RequestId): RpcId | undefined {
    const taken = this.#deadlines.take(deadline);
    if (taken === undefined) return undefined;
    const [awaited, deadlines] = taken;
    this.#deadlines = deadlines;
    return this.#awaits(awaited) ? awaited.rpcId : undefined;
  }

  /** Whether the attempt that asked for this answer is still going. */
  #awaits({ rpcId, answer }: Awaited): boolean {
    return answer.kind === "page"
      ? this.#collection(rpcId, answer.attempt) !== undefined
      : this.isProving(rpcId, answer.attempt);
  }

  /** The answers waited for. */
  awaited(): readonly Awaited[] {
    return this.#deadlines.values();
  }

  /** The RPC's work gone; whether it had any. */
  cancel(rpcId: RpcId): boolean {
    const hadPending = this.#pending.delete(rpcId);
    const hadOwner = this.#ownerByRpc.has(rpcId);
    this.#deadlines = this.#deadlines.retain((_, a) => a.rpcId !== rpcId);
    this.#mempoolScanReady.delete(rpcId);
    this.releaseOwner(rpcId);
    return hadPending || hadOwner;
  }

  #collection(rpcId: RpcId, requestId: RequestId): Collection | undefined {
    const collection = this.#collectingIn(rpcId);
    return collection?.requestId.equals(requestId) ? collection : undefined;
  }

  /** The RPCs with work in progress, in order. */
  working(): RpcId[] {
    return [...this.#pending.keys()].sort((a, b) => a - b);
  }

  /**
   * The structural invariants the lifecycle relies on: the two reservation
   * maps are each other's inverse, so an owner has at most one send; every
   * send in progress holds its owner; only an RPC collecting from the
   * mempool is ready for a mempool scan; and every deadline is for an answer
   * still waited for. A description of the first broken, in the other ports'
   * order.
   */
  invariants(): string | undefined {
    const leaked = this.awaited().find((a) => !this.#awaits(a));
    if (leaked !== undefined) {
      const { kind, attempt } = leaked.answer;
      return `a deadline outlived its answer: ${showRpc(leaked.rpcId)}'s ${kind} of ${attempt.toString()}`;
    }
    for (const [rpcId, owner] of sortedEntries(this.#ownerByRpc)) {
      const reserved = this.#rpcByOwner.get(owner);
      if (reserved !== rpcId) {
        return `${showRpc(rpcId)} holds ${showOwner(owner)}, which is reserved for ${optionRpc(reserved)}`;
      }
    }
    for (const [owner, rpcId] of sortedEntries(this.#rpcByOwner)) {
      const held = this.#ownerByRpc.get(rpcId);
      if (held !== owner) {
        const shown = held === undefined ? "None" : `Some(${showOwner(held)})`;
        return `${showOwner(owner)} is reserved for ${showRpc(rpcId)}, which holds ${shown}`;
      }
    }
    for (const rpcId of this.working()) {
      if (!this.#ownerByRpc.has(rpcId)) {
        return `${showRpc(rpcId)} is in progress without its owner reserved`;
      }
    }
    for (const rpcId of [...this.#mempoolScanReady].sort((a, b) => a - b)) {
      const collection = this.#collectingIn(rpcId);
      if (collection === undefined || collection.source.kind !== "mempool") {
        return `${showRpc(rpcId)} is ready for a mempool scan but not collecting from the mempool`;
      }
    }
    return undefined;
  }

  /** The State as JSON-ready data: what a node saves. */
  toJSON(): unknown {
    const requestId = (id: RequestId) => [id.session, id.execution, id.index];
    const cursor = (c: OwnedOutputsCursor) => ({
      ...c,
      tip: String(c.tip),
      afterExclusive: c.afterExclusive === undefined ? null : String(c.afterExclusive),
    });
    return {
      pending: [...this.#pending].map(([rpcId, phase]) => [
        rpcId,
        phase.kind === "proving"
          ? { kind: "proving", requestId: requestId(phase.requestId) }
          : {
              kind: "collecting",
              collection: {
                ...phase.collection,
                requestId: requestId(phase.collection.requestId),
                anchorRoot: String(phase.collection.anchorRoot),
                req: { ...phase.collection.req, fee: phase.collection.req.fee ?? null },
                selector: phase.collection.selector.toJSON(),
                mempoolCursor: cursor(phase.collection.mempoolCursor),
              },
            },
      ]),
      ownerByRpc: [...this.#ownerByRpc],
      rpcByOwner: [...this.#rpcByOwner],
      mempoolScanReady: [...this.#mempoolScanReady],
      lastMempoolScanRpc: this.#lastMempoolScanRpc ?? null,
      deadlines: this.#deadlines.entries().map(([deadline, { rpcId, answer }]) => ({
        deadline: requestId(deadline),
        rpcId,
        answer: { kind: answer.kind, attempt: requestId(answer.attempt) },
      })),
    };
  }

  /** A State saved with `toJSON`, read back. */
  static fromJSON(text: string): WalletSendState {
    // biome-ignore lint/suspicious/noExplicitAny: the saved form is read field by field.
    const data = JSON.parse(text) as any;
    const requestId = ([s, e, i]: [number, number, number]) => new RequestId(s, e, i);
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    const cursor = (c: any): OwnedOutputsCursor => ({
      owner: c.owner,
      generation: c.generation,
      tip: BigInt(c.tip),
      afterExclusive: c.afterExclusive === null ? undefined : BigInt(c.afterExclusive),
    });
    const pending = new Map<RpcId, Phase>();
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    for (const [rpcId, phase] of data.pending as Array<[RpcId, any]>) {
      if (phase.kind === "proving") {
        pending.set(rpcId, { kind: "proving", requestId: requestId(phase.requestId) });
      } else {
        const c = phase.collection;
        pending.set(rpcId, {
          kind: "collecting",
          collection: {
            requestId: requestId(c.requestId),
            anchorRoot: BigInt(c.anchorRoot),
            timestampMs: c.timestampMs,
            req: { ...c.req, fee: c.req.fee ?? undefined },
            selector: InputSelector.fromJSON(c.selector),
            mempoolCursor: cursor(c.mempoolCursor),
            source: c.source,
          },
        });
      }
    }
    let deadlines = Pending.empty<Awaited>();
    for (const { deadline, rpcId, answer } of data.deadlines) {
      const attempt = requestId(answer.attempt);
      deadlines = deadlines.add(requestId(deadline), {
        rpcId,
        answer: { kind: answer.kind, attempt },
      });
    }
    return new WalletSendState(
      pending,
      new Map(data.ownerByRpc),
      new Map(data.rpcByOwner),
      new Set(data.mempoolScanReady),
      data.lastMempoolScanRpc ?? undefined,
      deadlines,
    );
  }
}

function optionRpc(rpc: RpcId | undefined): string {
  return rpc === undefined ? "None" : `Some(${showRpc(rpc)})`;
}

function sortedEntries<K extends number, V>(map: ReadonlyMap<K, V>): Array<[K, V]> {
  return [...map].sort(([a], [b]) => a - b);
}

function persistedRequest(rpcId: RpcId, collection: Collection): CollectRequest | undefined {
  const source = collection.source;
  if (source.kind !== "persisted") return undefined;
  return {
    requestId: collection.requestId,
    rpcId,
    chunkSeq: source.chunkSeq,
    anchorRoot: collection.anchorRoot,
    owner: collection.req.from,
    nextIndex: source.nextIndex,
    maxScanPositions: OWNER_MAX_SCAN_POSITIONS,
    maxMatches: OWNER_MAX_MATCHES,
    mempoolCursor: collection.mempoolCursor,
  };
}

function mempoolRequest(rpcId: RpcId, collection: Collection): MempoolRequest | undefined {
  const source = collection.source;
  if (source.kind !== "mempool") return undefined;
  return {
    requestId: collection.requestId,
    rpcId,
    chunkSeq: source.chunkSeq,
    anchorRoot: collection.anchorRoot,
    cursor: collection.mempoolCursor,
    maxScanPositions: MEMPOOL_MAX_SCAN_POSITIONS,
    maxMatches: MEMPOOL_MAX_MATCHES,
  };
}

/** Whether a persisted page keeps to its request's bounds; the error when it does not. */
export function validatePersistedChunk(
  request: CollectRequest,
  chunk: OwnedUtxosChunk,
): string | undefined {
  const advanced = Math.max(0, chunk.nextIndex - request.nextIndex);
  const boundsValid =
    chunk.utxos.length <= request.maxMatches &&
    chunk.scannedPositions <= request.maxScanPositions &&
    chunk.utxos.length <= chunk.scannedPositions &&
    chunk.nextIndex >= request.nextIndex &&
    chunk.nextIndex <= chunk.frontierExclusive &&
    advanced === chunk.scannedPositions &&
    chunk.complete === (chunk.nextIndex === chunk.frontierExclusive) &&
    (chunk.complete || chunk.nextIndex > request.nextIndex);
  return boundsValid
    ? undefined
    : "invalid wallet-send persisted UTXO chunk bounds or cursor progress";
}

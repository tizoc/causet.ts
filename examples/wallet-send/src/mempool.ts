// The part of the mempool wallet send reads: which commitments its
// transactions spend, and a bounded, cursor-pinned scan of one owner's
// unspent outputs.
//
// A mempool is a value: accepting a transaction or moving to a new tip
// gives a new one, sharing what did not change.

import {
  type BlockHash,
  type Commitment,
  commitment as commitmentOf,
  compareWords,
  type Owner,
  type Root,
  type SubmittedTx,
  type Utxo,
} from "./domain.ts";

/**
 * A stable cursor for one owner's scan, valid for one mempool generation at
 * one chain tip.
 */
export interface OwnedOutputsCursor {
  readonly owner: Owner;
  readonly generation: number;
  readonly tip: BlockHash;
  readonly afterExclusive: Commitment | undefined;
}

export function sameCursor(a: OwnedOutputsCursor, b: OwnedOutputsCursor): boolean {
  return (
    a.owner === b.owner &&
    a.generation === b.generation &&
    a.tip === b.tip &&
    a.afterExclusive === b.afterExclusive
  );
}

export interface OwnedOutputsChunk {
  readonly items: ReadonlyArray<readonly [Commitment, Utxo]>;
  readonly next: OwnedOutputsCursor | undefined;
  readonly scannedPositions: number;
}

export type OwnedOutputsReadError = "invalid_limits" | "stale";

/** A chunk, or why there is none. */
export type ChunkResult =
  | { readonly ok: true; readonly chunk: OwnedOutputsChunk }
  | { readonly ok: false; readonly error: OwnedOutputsReadError };

// The index of the first of `sorted` above `after`.
function firstAbove(sorted: readonly Commitment[], after: Commitment): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((sorted[mid] as Commitment) <= after) low = mid + 1;
    else high = mid;
  }
  return low;
}

export class Mempool {
  /** Bumped on every structural change and every new tip. */
  readonly generation: number;
  readonly tip: BlockHash;
  /** The UTXO root the mempool is built on. */
  readonly tipRoot: Root;
  readonly #spends: ReadonlySet<Commitment>;
  readonly #outputs: ReadonlyMap<Commitment, Utxo>;
  /** Each owner's outputs, in commitment order. */
  readonly #ownerOutputs: ReadonlyMap<Owner, readonly Commitment[]>;

  private constructor(
    generation: number,
    tip: BlockHash,
    tipRoot: Root,
    spends: ReadonlySet<Commitment>,
    outputs: ReadonlyMap<Commitment, Utxo>,
    ownerOutputs: ReadonlyMap<Owner, readonly Commitment[]>,
  ) {
    this.generation = generation;
    this.tip = tip;
    this.tipRoot = tipRoot;
    this.#spends = spends;
    this.#outputs = outputs;
    this.#ownerOutputs = ownerOutputs;
  }

  static create(tip: BlockHash, tipRoot: Root): Mempool {
    return new Mempool(0, tip, tipRoot, new Set(), new Map(), new Map());
  }

  /** Accepts a transaction: its inputs are spent, its outputs indexed. */
  accept(inputs: readonly Commitment[], outputs: readonly Utxo[]): Mempool {
    const spends = new Set(this.#spends);
    for (const input of inputs) spends.add(input);
    const all = new Map(this.#outputs);
    const owners = new Map(this.#ownerOutputs);
    for (const utxo of outputs) {
      const c = commitmentOf(utxo);
      if (utxo.recipient.kind === "key") {
        const owner = utxo.recipient.owner;
        const owned = owners.get(owner) ?? [];
        // Kept sorted, each commitment once.
        const at = firstAbove(owned, c);
        if (owned[at - 1] !== c) owners.set(owner, [...owned.slice(0, at), c, ...owned.slice(at)]);
      }
      all.set(c, utxo);
    }
    return new Mempool(this.generation + 1, this.tip, this.tipRoot, spends, all, owners);
  }

  /** A submitted transaction enters the mempool. */
  submit(tx: SubmittedTx): Mempool {
    return this.accept(tx.inputs, tx.outputs);
  }

  /** A new chain tip. */
  withTip(tip: BlockHash): Mempool {
    return new Mempool(
      this.generation + 1,
      tip,
      this.tipRoot,
      this.#spends,
      this.#outputs,
      this.#ownerOutputs,
    );
  }

  /** The same mempool, built on `root`. */
  withTipRoot(root: Root): Mempool {
    return new Mempool(
      this.generation,
      this.tip,
      root,
      this.#spends,
      this.#outputs,
      this.#ownerOutputs,
    );
  }

  hasSpend(c: Commitment): boolean {
    return this.#spends.has(c);
  }

  beginOwnedScan(owner: Owner): OwnedOutputsCursor {
    return { owner, generation: this.generation, tip: this.tip, afterExclusive: undefined };
  }

  validateCursor(cursor: OwnedOutputsCursor): boolean {
    return cursor.generation === this.generation && cursor.tip === this.tip;
  }

  /**
   * One bounded page of the owner's unspent outputs. The cursor advances
   * over every inspected position, spent ones included.
   */
  ownedOutputsChunk(
    cursor: OwnedOutputsCursor,
    maxScanPositions: number,
    maxMatches: number,
  ): ChunkResult {
    if (maxScanPositions === 0 || maxMatches === 0) return { ok: false, error: "invalid_limits" };
    if (!this.validateCursor(cursor)) return { ok: false, error: "stale" };
    const owned = this.#ownerOutputs.get(cursor.owner);
    if (owned === undefined) {
      return { ok: true, chunk: { items: [], next: undefined, scannedPositions: 0 } };
    }
    let at = cursor.afterExclusive === undefined ? 0 : firstAbove(owned, cursor.afterExclusive);
    let after = cursor.afterExclusive;
    const items: Array<readonly [Commitment, Utxo]> = [];
    let scanned = 0;
    while (scanned < maxScanPositions && items.length < maxMatches && at < owned.length) {
      const c = owned[at] as Commitment;
      at++;
      after = c;
      scanned++;
      if (this.hasSpend(c)) continue;
      items.push([c, this.#outputs.get(c) as Utxo]);
    }
    const next = at < owned.length ? { ...cursor, afterExclusive: after } : undefined;
    return { ok: true, chunk: { items, next, scannedPositions: scanned } };
  }
}

/** Commitments sorted in their unsigned order, as the other ports' sets iterate. */
export function sortedCommitments(set: Iterable<Commitment>): Commitment[] {
  return [...set].sort(compareWords);
}

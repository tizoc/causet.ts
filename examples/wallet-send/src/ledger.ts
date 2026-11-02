// The UTXO ledger as a fixed-depth Merkle tree, and what a light node asks a
// full peer for: some of its UTXOs by leaf index, each with its proof.
//
// The hash is small and not cryptographic, but the tree is real: a peer that
// alters an item, or answers for another index, gives a proof that does not
// lead to the root. It is the Rust port's hash, bit for bit, worked on 32-bit
// halves (`u64.ts`).

import {
  type Commitment,
  commitment,
  type Owner,
  ownedBy,
  type Root,
  showRoot,
  type Utxo,
} from "./domain.ts";
import * as u64 from "./u64.ts";

/** The tree's depth: `LEAVES` leaves. */
export const DEPTH = 8;
export const LEAVES = 1 << DEPTH;

/** A leaf's siblings, from the leaf up. */
export type Proof = readonly bigint[];

// The golden ratio's 64 bits, which the leaf and node hashes mix in.
const GOLDEN_HI = 0x9e3779b9;
const GOLDEN_LO = 0x7f4a7c15;

// The hash of the leaf at `index`, holding `leaf` or empty, into u64.hi:lo.
function leafHash(index: number, leaf: Commitment | undefined): void {
  let leafHi = 0;
  let leafLo = 0x5bd1e995;
  if (leaf !== undefined) {
    u64.mix(u64.hiOf(leaf), u64.loOf(leaf));
    leafHi = u64.hi;
    leafLo = (u64.lo | 1) >>> 0;
  }
  u64.mul(0, index >>> 0, GOLDEN_HI, GOLDEN_LO);
  u64.mix((u64.hi ^ leafHi) >>> 0, (u64.lo ^ leafLo) >>> 0);
}

// The hash of a node over its children, into u64.hi:lo.
function nodeHash(leftHi: number, leftLo: number, rightHi: number, rightLo: number): void {
  u64.add(rightHi, rightLo, GOLDEN_HI, GOLDEN_LO);
  u64.mix(u64.hi, u64.lo);
  u64.mix((leftHi ^ u64.hi) >>> 0, (leftLo ^ u64.lo) >>> 0);
}

/** One level of the tree: each node's high and low halves. */
interface Level {
  readonly hi: Uint32Array;
  readonly lo: Uint32Array;
}

/**
 * The ledger: a UTXO at some of its leaves. It is changed only by `set` and
 * `delete`, which drop the levels it worked out, so a ledger that is not
 * changed hashes once however often it is proved.
 */
export class Ledger {
  readonly #leaves: Map<number, Utxo>;
  #levels: Level[] | undefined = undefined;

  constructor(leaves: Iterable<readonly [number, Utxo]> = []) {
    this.#leaves = new Map(leaves);
  }

  clone(): Ledger {
    const copy = new Ledger(this.#leaves);
    copy.#levels = this.#levels;
    return copy;
  }

  get(index: number): Utxo | undefined {
    return this.#leaves.get(index);
  }

  has(index: number): boolean {
    return this.#leaves.has(index);
  }

  set(index: number, utxo: Utxo): void {
    this.#leaves.set(index, utxo);
    this.#levels = undefined;
  }

  delete(index: number): void {
    if (this.#leaves.delete(index)) this.#levels = undefined;
  }

  get size(): number {
    return this.#leaves.size;
  }

  /** The leaves, by index. */
  entries(): Array<readonly [number, Utxo]> {
    return [...this.#leaves].sort(([a], [b]) => a - b);
  }

  /** The indexes holding a UTXO, in order. */
  indexes(): number[] {
    return [...this.#leaves.keys()].sort((a, b) => a - b);
  }

  root(): Root {
    const top = this.#levelsNow()[DEPTH] as Level;
    return u64.toBigInt(top.hi[0] as number, top.lo[0] as number);
  }

  /** The proof of the leaf at `index`, present or empty. */
  prove(index: number): Proof {
    const levels = this.#levelsNow();
    let position = index;
    const siblings: bigint[] = [];
    for (let depth = 0; depth < DEPTH; depth++) {
      const level = levels[depth] as Level;
      const sibling = position ^ 1;
      siblings.push(u64.toBigInt(level.hi[sibling] as number, level.lo[sibling] as number));
      position >>>= 1;
    }
    return siblings;
  }

  /** The UTXOs of `owner`, by leaf index. */
  owned(owner: Owner): Array<readonly [number, Utxo]> {
    return this.entries().filter(([, utxo]) => ownedBy(utxo, owner));
  }

  /** A free leaf, the lowest. */
  freeLeaf(): number | undefined {
    for (let index = 0; index < LEAVES; index++) if (!this.#leaves.has(index)) return index;
    return undefined;
  }

  // Every level, the leaves' hashes first and the root last.
  #levelsNow(): Level[] {
    if (this.#levels !== undefined) return this.#levels;
    let level: Level = { hi: new Uint32Array(LEAVES), lo: new Uint32Array(LEAVES) };
    for (let index = 0; index < LEAVES; index++) {
      const utxo = this.#leaves.get(index);
      leafHash(index, utxo === undefined ? undefined : commitment(utxo));
      level.hi[index] = u64.hi;
      level.lo[index] = u64.lo;
    }
    const levels: Level[] = [level];
    for (let width = LEAVES / 2; width >= 1; width /= 2) {
      const up: Level = { hi: new Uint32Array(width), lo: new Uint32Array(width) };
      for (let i = 0; i < width; i++) {
        nodeHash(
          level.hi[2 * i] as number,
          level.lo[2 * i] as number,
          level.hi[2 * i + 1] as number,
          level.lo[2 * i + 1] as number,
        );
        up.hi[i] = u64.hi;
        up.lo[i] = u64.lo;
      }
      levels.push(up);
      level = up;
    }
    this.#levels = levels;
    return levels;
  }
}

/** Whether `proof` shows `leaf` (a commitment, or empty) at `index` under `root`. */
export function verify(
  root: Root,
  index: number,
  leaf: Commitment | undefined,
  proof: Proof,
): boolean {
  if (index >= LEAVES || proof.length !== DEPTH) return false;
  leafHash(index, leaf);
  let h = u64.hi;
  let l = u64.lo;
  let position = index;
  for (const sibling of proof) {
    if (position % 2 === 0) nodeHash(h, l, u64.hiOf(sibling), u64.loOf(sibling));
    else nodeHash(u64.hiOf(sibling), u64.loOf(sibling), h, l);
    h = u64.hi;
    l = u64.lo;
    position = Math.floor(position / 2);
  }
  return u64.toBigInt(h, l) === root;
}

// ---------------------------------------------------------------------------
// What a light node asks a full peer, and what it answers.

/** A leaf the light node expects to hold `expected`. */
export interface IndexRef {
  readonly index: number;
  readonly expected: Commitment;
}

/** Some leaves of the ledger at `root`, each with its proof. */
export interface ProbeRequest {
  readonly root: Root;
  readonly items: readonly IndexRef[];
}

export function sameProbeRequest(a: ProbeRequest, b: ProbeRequest): boolean {
  return (
    a.root === b.root &&
    a.items.length === b.items.length &&
    a.items.every((item, i) => {
      const other = b.items[i] as IndexRef;
      return item.index === other.index && item.expected === other.expected;
    })
  );
}

/** One leaf as the peer answers it: the UTXO there, if any, and its proof. */
export interface ProvedItem {
  readonly index: number;
  readonly utxo: Utxo | undefined;
  readonly proof: Proof;
}

export interface ProbeResponse {
  readonly root: Root;
  readonly items: readonly ProvedItem[];
}

/** A peer's answer to a probe: data, or `unavailable` when it lacks the ledger at that root. */
export type PeerAnswer =
  | { readonly kind: "data"; readonly response: ProbeResponse }
  | { readonly kind: "unavailable" };

/** What a verified probe shows at its root. */
export interface Verified {
  readonly root: Root;
  /** The leaves that hold the expected UTXO. */
  readonly found: ReadonlyArray<readonly [number, Utxo]>;
  /** The leaves that do not: the expected UTXO is not in the ledger. */
  readonly missing: readonly number[];
}

/** A verification's result: what it shows, or why it failed. */
export type Verification =
  | { readonly ok: true; readonly verified: Verified }
  | { readonly ok: false; readonly error: string };

/**
 * Whether the response answers exactly the request: its root, and every
 * requested leaf once, nothing else. Checked before verification; the error
 * when it does not.
 */
export function covers(request: ProbeRequest, response: ProbeResponse): string | undefined {
  if (response.root !== request.root) {
    return `answered root ${showRoot(response.root)}, asked ${showRoot(request.root)}`;
  }
  const asked = new Set(request.items.map((item) => item.index));
  const answered = new Set<number>();
  for (const item of response.items) {
    if (answered.has(item.index)) return `leaf ${item.index} answered twice`;
    answered.add(item.index);
  }
  if (answered.size !== asked.size || [...answered].some((index) => !asked.has(index))) {
    return "answered other leaves than asked";
  }
  return undefined;
}

/** Verifies every item's proof, and says which expected UTXOs are there. */
export function verifyResponse(request: ProbeRequest, response: ProbeResponse): Verification {
  const expected = new Map(request.items.map((item) => [item.index, item.expected] as const));
  const found: Array<readonly [number, Utxo]> = [];
  const missing: number[] = [];
  for (const item of response.items) {
    const leaf = item.utxo === undefined ? undefined : commitment(item.utxo);
    if (!verify(response.root, item.index, leaf, item.proof)) {
      return { ok: false, error: `the proof of leaf ${item.index} fails` };
    }
    if (item.utxo !== undefined && leaf === expected.get(item.index)) {
      found.push([item.index, item.utxo]);
    } else {
      missing.push(item.index);
    }
  }
  return { ok: true, verified: { root: response.root, found, missing } };
}

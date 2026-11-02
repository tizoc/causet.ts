// The choices of a run, and the step kinds a run uses.
//
// A seeded generator is SplitMix64, bit for bit the Rust and OCaml ports'
// stream, and a bounded draw is the 64-bit draw's remainder by the bound, as
// there: a planted bug is found at the same seed on all three. It runs on
// every choice, so the 64-bit arithmetic is done on two 32-bit halves, with
// no allocation. Bounds go up to 2^53, the largest a choice can be held in a
// `number` exactly below.

import { Rejected } from "./run.ts";

/** The largest bound a draw takes: every choice below it is a safe integer. */
const maxBound = 2 ** 53;

// The result of the last SplitMix64 step or multiplication, as two unsigned
// 32-bit halves: module state, so that a draw allocates nothing.
let outHi = 0;
let outLo = 0;

// (ah:al) * (bh:bl) modulo 2^64. The low halves' full product is made from
// 16-bit pieces, each exact in a double; the cross terms only reach the high
// half, where `Math.imul` keeps their low 32 bits.
function mul64(ah: number, al: number, bh: number, bl: number): void {
  const a0 = al & 0xffff;
  const a1 = al >>> 16;
  const b0 = bl & 0xffff;
  const b1 = bl >>> 16;
  const p00 = a0 * b0;
  const p01 = a0 * b1;
  const p10 = a1 * b0;
  const p11 = a1 * b1;
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  outLo = (mid & 0xffff) * 0x10000 + (p00 & 0xffff);
  const carry = p11 + (p01 >>> 16) + (p10 >>> 16) + Math.floor(mid / 0x10000);
  outHi = (carry + Math.imul(al, bh) + Math.imul(ah, bl)) >>> 0;
}

// One SplitMix64 output from the state after adding the golden gamma to
// (hi:lo), into outHi:outLo.
function mix(hi: number, lo: number): void {
  // z ^= z >> 30; z *= 0xbf58476d1ce4e5b9
  let xl = (lo ^ ((lo >>> 30) | (hi << 2))) >>> 0;
  let xh = (hi ^ (hi >>> 30)) >>> 0;
  mul64(xh, xl, 0xbf58476d, 0x1ce4e5b9);
  // z ^= z >> 27; z *= 0x94d049bb133111eb
  xl = (outLo ^ ((outLo >>> 27) | (outHi << 5))) >>> 0;
  xh = (outHi ^ (outHi >>> 27)) >>> 0;
  mul64(xh, xl, 0x94d049bb, 0x133111eb);
  // z ^= z >> 31
  const zl = (outLo ^ ((outLo >>> 31) | (outHi << 1))) >>> 0;
  outHi = (outHi ^ (outHi >>> 31)) >>> 0;
  outLo = zl;
}

// The 64-bit number hi:lo modulo n, for 2 <= n <= 2^53. Below 2^37 it is
// worked out by long division in doubles, every intermediate value exact;
// above, which only `next` and very wide ranges reach, with a bigint.
function remainder(hi: number, lo: number, n: number): number {
  if (n <= 0x200000) return ((hi % n) * 0x100000000 + lo) % n;
  if (n <= 2 ** 37) {
    let r = hi % n;
    r = (r * 0x10000 + (lo >>> 16)) % n;
    return (r * 0x10000 + (lo & 0xffff)) % n;
  }
  return Number(((BigInt(hi) << 32n) | BigInt(lo)) % BigInt(n));
}

function checkSeed(seed: number): void {
  if (!Number.isSafeInteger(seed) || seed < 0) {
    throw new RangeError(`causet/test: a seed is a whole number from 0, got ${seed}`);
  }
}

// Makes a generator that keeps its choices, or replays a list: only `check`,
// `search` and `replay` make them. Set by `Rng`'s static block, which can
// reach its private fields.
let recordingRng: (seed: number) => Rng;
let replayingRng: (choices: readonly number[]) => Rng;

/**
 * The choices of a run. Every draw is a bounded integer, "3 out of 0..10",
 * and 0 is always the simplest answer.
 *
 * A generator made by `new Rng(seed)` draws from a seed (SplitMix64: the
 * same seed, the same sequence, on every platform and in every port). One
 * that `check` or `replay` makes also keeps every choice it makes, or
 * replays a list of them: then a run is described completely by its list.
 * A generator is shared by reference, so a scenario, a simulated network and
 * a test's own steps can draw from one stream together, in the order the
 * run draws.
 */
export class Rng {
  #seed: number | undefined;
  #hi = 0;
  #lo = 0;
  // A replayed list, and where it is; past its end every choice is 0.
  #replay: readonly number[] | undefined = undefined;
  #at = 0;
  // Every choice made, when they are kept.
  #kept: number[] | undefined = undefined;

  static {
    recordingRng = (seed) => {
      const rng = new Rng(seed);
      rng.#kept = [];
      return rng;
    };
    replayingRng = (choices) => {
      const rng = new Rng(0);
      rng.#seed = undefined;
      rng.#replay = [...choices];
      rng.#kept = [];
      return rng;
    };
  }

  /** A generator starting from `seed`, a whole number from 0 to `Number.MAX_SAFE_INTEGER`. */
  constructor(seed: number) {
    checkSeed(seed);
    this.#seed = seed;
    this.#hi = Math.floor(seed / 0x100000000);
    this.#lo = seed >>> 0;
  }

  /** The seed, for a generator drawing from one; `undefined` when it replays a list. */
  get seed(): number | undefined {
    return this.#seed;
  }

  /** The choices made so far, if this generator keeps them. */
  choices(): number[] | undefined {
    return this.#kept === undefined ? undefined : [...this.#kept];
  }

  /**
   * A number in `0 .. n - 1`; 0, and no choice made, when `n` is 0 or 1.
   * `n` is a whole number up to 2^53.
   */
  below(n: number): number {
    if (n <= 1) return 0;
    if (!Number.isInteger(n) || n > maxBound) {
      throw new RangeError(`causet/test: a bound is a whole number up to 2^53, got ${n}`);
    }
    let choice: number;
    const replay = this.#replay;
    if (replay === undefined) {
      const lo = this.#lo + 0x7f4a7c15;
      const hi = (this.#hi + 0x9e3779b9 + (lo > 0xffffffff ? 1 : 0)) >>> 0;
      this.#hi = hi;
      this.#lo = lo >>> 0;
      mix(hi, this.#lo);
      choice = remainder(outHi, outLo, n);
    } else {
      const c = this.#at < replay.length ? (replay[this.#at] as number) : 0;
      this.#at++;
      choice = Math.min(c, n - 1);
    }
    this.#kept?.push(choice);
    return choice;
  }

  /**
   * As many bits as a choice holds, as one choice: a number below
   * `Number.MAX_SAFE_INTEGER` (2^53 - 1). Every port draws it below the same
   * bound, so a seed's stream, and every world `split` seeds from it, is the
   * same in every port.
   */
  next(): number {
    return this.below(Number.MAX_SAFE_INTEGER);
  }

  /**
   * A generator for the run's world: one choice, a seed, and a generator
   * seeded from it that records nothing. The world (a simulated network,
   * Services' delays) draws from it, the run's steps from this one: neither
   * then shifts the other's draws, and a run's choices are its steps' and
   * the seed. Replaying them replays the world; shrinking tries the seed as
   * one choice.
   */
  split(): Rng {
    return new Rng(this.next());
  }

  /** A number in `low .. high`. */
  between(low: number, high: number): number {
    const span = high > low ? high - low : 0;
    return low + this.below(Math.min(span + 1, maxBound));
  }

  /** True with probability `numerator / denominator`; a choice of 0 says no. */
  chance(numerator: number, denominator: number): boolean {
    const no = denominator > numerator ? denominator - numerator : 0;
    return this.below(denominator) >= no;
  }

  /**
   * Whether a run takes another step: 15 times in 16, so a run takes 16
   * steps on average. One choice per step, so deleting a choice while
   * shrinking deletes a step, and a run whose choices ran out stops.
   */
  more(): boolean {
    return this.chance(15, 16);
  }

  /** One of `items`, the first being the simplest. */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new RangeError("causet/test: pick from no items");
    return items[this.below(items.length)] as T;
  }

  /**
   * Ends this run as rejected (an invalid fixture, say): `check` does not
   * count it as a run or a failure, and neither does shrinking.
   */
  reject(): never {
    throw new Rejected();
  }

  /** `Rng(seed 3)`, or `Rng(replay 2 of 5)`. */
  toString(): string {
    return this.#replay === undefined
      ? `Rng(seed ${this.#seed})`
      : `Rng(replay ${this.#at} of ${this.#replay.length})`;
  }
}

/** @internal A generator from `seed` that keeps its choices. */
export function recording(seed: number): Rng {
  return recordingRng(seed);
}

/**
 * @internal A generator replaying `choices`, each clamped to its draw's
 * bound, then 0; it keeps the choices it actually makes.
 */
export function replaying(choices: readonly number[]): Rng {
  return replayingRng(choices);
}

/**
 * The step kinds a run uses, drawn once at its start: each is on with
 * chance 1/2, a choice of 0 meaning on, so that shrinking turns kinds back
 * on toward the plain mix; if none is on, all are. Runs then differ in what
 * they stress, which reaches rare combinations in fewer runs than one mix
 * for every run ("swarm testing").
 */
export class Swarm<K> {
  readonly #on: ReadonlyArray<readonly [K, number]>;
  // The weights of the kinds on, summed.
  readonly #total: number;

  /**
   * Draws which of `kinds` this run uses; each comes with its weight, the
   * first being the simplest. The weights must be positive whole numbers,
   * and their total at most `Number.MAX_SAFE_INTEGER`, so that a pick among
   * any of them is exact.
   */
  constructor(rng: Rng, kinds: ReadonlyArray<readonly [K, number]>) {
    if (kinds.length === 0) throw new RangeError("causet/test: a swarm of no kinds");
    let total = 0;
    for (const [, weight] of kinds) {
      if (!Number.isInteger(weight) || weight <= 0) {
        throw new RangeError("causet/test: a kind of weight 0 is never picked");
      }
      total += weight;
      if (total > Number.MAX_SAFE_INTEGER) {
        throw new RangeError(
          "causet/test: a swarm's weights must total at most Number.MAX_SAFE_INTEGER",
        );
      }
    }
    const on = kinds.filter(() => rng.below(2) === 0);
    this.#on = on.length === 0 ? [...kinds] : on;
    this.#total = this.#on.reduce((sum, [, weight]) => sum + weight, 0);
  }

  /** One of the kinds on, by weight. */
  pick(rng: Rng): K {
    let at = rng.below(this.#total);
    for (const [kind, weight] of this.#on) {
      if (at < weight) return kind;
      at -= weight;
    }
    throw new Error("causet/test: a draw below the total weight");
  }

  /** The kinds on, in the order given. */
  kinds(): K[] {
    return this.#on.map(([kind]) => kind);
  }
}

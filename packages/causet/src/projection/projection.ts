// Projections, the projector that feeds and warms them up, and the two
// checks: restart equivalence and incremental-equals-from-scratch.

import { debugValue } from "../debug.ts";

/**
 * Folds records, in log order, into outputs. Its State is its own: a class's
 * fields or a closure's variables.
 */
export interface Projection<R, O> {
  /** Its name, for diagnostics. */
  readonly name: string;
  /**
   * How far back in event time its context reaches, in milliseconds: a
   * warm-up feeds it the stored records of this window again. Absent: it
   * keeps no context, and is not warmed up.
   */
  readonly retentionMs?: number | undefined;
  /** Processes one record, giving what it derives from it, in order. */
  process(record: R): readonly O[];
}

interface Slot<R, O> {
  readonly projection: Projection<R, O>;
  /** During a warm-up, the event time its window starts at. */
  warmFrom: number | undefined;
}

/**
 * Feeds records to projections, in the order they were added, and warms
 * them up after a restart. All its projections derive outputs of one type.
 *
 * It stores nothing: the records, the outputs and the cursor are the
 * application's. A record's outputs are stored before, or atomically with,
 * the cursor's advance past it, and processing resumes strictly after the
 * cursor. Storing outputs first and advancing the cursor separately writes
 * some again after a crash, which is safe only if writes are duplicate-safe
 * by the outputs' keys and `checkRestarts` holds. What a warm-up derives is
 * dropped, never stored. Outputs can be rebuilt only where their records
 * are still stored: from the log's beginning, or from a checkpoint.
 */
export class Projector<R, O> {
  readonly #time: (record: R) => number;
  readonly #slots: Slot<R, O>[] = [];

  /**
   * `time` is a record's event time, in milliseconds: when it happened, not
   * when it arrived.
   */
  constructor(time: (record: R) => number) {
    this.#time = time;
  }

  /** Adds a projection after those already added. */
  add(projection: Projection<R, O>): void {
    this.#slots.push({ projection, warmFrom: undefined });
  }

  /** The projections' names, in order. */
  names(): string[] {
    return this.#slots.map((s) => s.projection.name);
  }

  /** Processes a record: what every projection derives from it, in projection order. */
  process(record: R): O[] {
    const out: O[] = [];
    for (const slot of this.#slots) {
      for (const o of slot.projection.process(record)) out.push(o);
    }
    return out;
  }

  /** The longest retention of any projection; `undefined` when none keeps context. */
  maxRetentionMs(): number | undefined {
    let max: number | undefined;
    for (const slot of this.#slots) {
      const r = slot.projection.retentionMs;
      if (r !== undefined && (max === undefined || r > max)) max = r;
    }
    return max;
  }

  /**
   * Starts a warm-up after a restart: `lastTimeMs` is the latest event time
   * among the records up to the cursor. Each projection's window starts at
   * `lastTimeMs` minus its retention, and never before 0. Returns the
   * earliest of them: the event time from which the application reads its
   * stored log to feed `warm`. `undefined` when no projection keeps context.
   */
  warmUpFrom(lastTimeMs: number): number | undefined {
    let earliest: number | undefined;
    for (const slot of this.#slots) {
      const r = slot.projection.retentionMs;
      slot.warmFrom = r === undefined ? undefined : Math.max(0, lastTimeMs - r);
      if (slot.warmFrom !== undefined && (earliest === undefined || slot.warmFrom < earliest)) {
        earliest = slot.warmFrom;
      }
    }
    return earliest;
  }

  /**
   * Feeds a stored record during a warm-up, in log order, to the projections
   * whose window it falls in, and drops what they derive: a replayed record
   * may lack context older than the window, so its outputs can differ from
   * those stored, and must not overwrite them.
   */
  warm(record: R): void {
    const time = this.#time(record);
    for (const slot of this.#slots) {
      if (slot.warmFrom !== undefined && time >= slot.warmFrom) slot.projection.process(record);
    }
  }

  /** The whole warm-up over the records up to the cursor, in log order, for a log held in memory. */
  warmUp(log: readonly R[]): void {
    if (log.length === 0) return;
    let last = Number.NEGATIVE_INFINITY;
    for (const record of log) last = Math.max(last, this.#time(record));
    if (this.warmUpFrom(last) !== undefined) {
      for (const record of log) this.warm(record);
    }
  }
}

/** A check's verdict: it held, or where it first failed. */
export type CheckResult<E> = { readonly ok: true } | { readonly ok: false; readonly error: E };

const held: { readonly ok: true } = Object.freeze({ ok: true });

// Whether `items` holds an item not yet matched for which `same` holds,
// which it then marks: how a Set's object items and a Map's entries with
// object keys are found in another, where identity is not the question.
// The first will do: structural equality is an equivalence, so any two
// candidates are interchangeable.
function matchIn<T>(items: readonly T[], matched: boolean[], same: (item: T) => boolean): boolean {
  for (let i = 0; i < items.length; i++) {
    if (!matched[i] && same(items[i] as T)) {
      matched[i] = true;
      return true;
    }
  }
  return false;
}

/**
 * Structural equality, as the other ports compare outputs (Rust's derived
 * `PartialEq`, OCaml's `=`), and what the checks use unless given `equal`.
 * Strings, numbers, bigints and booleans compare by `===` (so `NaN` differs
 * from itself, and `-0` equals `0`); arrays and byte arrays index by index,
 * a hole equal only to a hole; a `Map` by its entries and a `Set` by its
 * items, in any order, an entry whose key is an object matched by its key
 * and value together; a `Date`
 * by its time; any other object by its prototype and its own enumerable
 * fields. A class that keeps its state in `#` fields shows none of it: its
 * values all compare equal, so the check needs `equal`.
 */
export function structuralEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (Array.isArray(a)) {
    // Every index, holes included: `every` would skip them.
    const other = b as unknown[];
    if (a.length !== other.length) return false;
    for (let i = 0; i < a.length; i++) {
      const filled = i in a;
      if (filled !== i in other || (filled && !structuralEqual(a[i], other[i]))) return false;
    }
    return true;
  }
  if (ArrayBuffer.isView(a)) {
    const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const view = b as ArrayBufferView;
    const y = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    return x.length === y.length && x.every((byte, i) => byte === y[i]);
  }
  if (a instanceof Date) return a.getTime() === (b as Date).getTime();
  if (a instanceof Map) {
    const other = b as Map<unknown, unknown>;
    if (a.size !== other.size) return false;
    const entries = [...other];
    const matched = entries.map(() => false);
    for (const [k, v] of a) {
      if (typeof k !== "object" || k === null) {
        if (!other.has(k) || !structuralEqual(v, other.get(k))) return false;
      } else if (
        !matchIn(entries, matched, ([ok, ov]) => structuralEqual(k, ok) && structuralEqual(v, ov))
      ) {
        return false;
      }
    }
    return true;
  }
  if (a instanceof Set) {
    const other = b as Set<unknown>;
    if (a.size !== other.size) return false;
    const items = [...other];
    const matched = items.map(() => false);
    for (const item of a) {
      if (typeof item !== "object" || item === null) {
        if (!other.has(item)) return false;
      } else if (!matchIn(items, matched, (o) => structuralEqual(item, o))) {
        return false;
      }
    }
    return true;
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(b, key)) return false;
    if (
      !structuralEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
    ) {
      return false;
    }
  }
  return true;
}

/** Where a restarted pass first differs from the uninterrupted one. */
export interface Difference<O> {
  /**
   * How many records the latest restart before it had processed (its
   * cursor); `undefined` when the two passes differ without any restart:
   * the projections are not deterministic.
   */
  readonly restart: number | undefined;
  /** The index of the record whose outputs differ. */
  readonly record: number;
  /** What the uninterrupted pass derived from it. */
  readonly expected: readonly O[];
  /** What the restarted pass did. */
  readonly actual: readonly O[];
}

/**
 * A difference in words, outputs printed by `show` (their `Debug` form
 * unless given): `after a restart at 3, record 4 derived [..] instead of [..]`.
 */
export function differenceMessage<O>(
  d: Difference<O>,
  show: (output: O) => string = debugValue,
): string {
  const list = (os: readonly O[]): string => `[${os.map(show).join(", ")}]`;
  const when = d.restart === undefined ? "without a restart" : `after a restart at ${d.restart}`;
  return `${when}, record ${d.record} derived ${list(d.actual)} instead of ${list(d.expected)}`;
}

/**
 * Restart equivalence, with a restart set up the default way: a fresh
 * projector warmed up from the records before it (`Projector.warmUp`).
 */
export function checkRestarts<R, O>(
  fresh: () => Projector<R, O>,
  records: readonly R[],
  restarts: Iterable<number>,
  options: { readonly equal?: (a: O, b: O) => boolean } = {},
): CheckResult<Difference<O>> {
  return checkRestartsWith(
    fresh,
    (prefix) => {
      const projector = fresh();
      projector.warmUp(prefix);
      return projector;
    },
    records,
    restarts,
    options,
  );
}

/**
 * Restart equivalence, with the application's own restart: `restarted` is
 * given the records up to the cursor and returns the projector ready to go
 * on (seeded from a checkpoint, warmed up). Runs `records` once without a
 * restart and once restarting before each index in `restarts`, one after
 * another, and returns the first record whose outputs differ, in order.
 */
export function checkRestartsWith<R, O>(
  fresh: () => Projector<R, O>,
  restarted: (prefix: readonly R[]) => Projector<R, O>,
  records: readonly R[],
  restarts: Iterable<number>,
  options: { readonly equal?: (a: O, b: O) => boolean } = {},
): CheckResult<Difference<O>> {
  const equal = options.equal ?? structuralEqual;
  const at = new Set(restarts);
  const uninterrupted = fresh();
  const expected = records.map((record) => uninterrupted.process(record));
  let projector = fresh();
  let restart: number | undefined;
  for (let index = 0; index < records.length; index++) {
    if (at.has(index)) {
      projector = restarted(records.slice(0, index));
      restart = index;
    }
    const actual = projector.process(records[index] as R);
    const wanted = expected[index] as O[];
    if (actual.length !== wanted.length || actual.some((o, i) => !equal(o, wanted[i] as O))) {
      return { ok: false, error: { restart, record: index, expected: wanted, actual } };
    }
  }
  return held;
}

/**
 * Where what a projection stores for a key differs from what recomputing it
 * from every record gives.
 */
export interface Mismatch<O> {
  /** The index of the record after which they differ. */
  readonly record: number;
  /** The output's key. */
  readonly key: string;
  /** The key's last output: what the application stores. */
  readonly stored: O;
  /** The key's output recomputed from every record so far. */
  readonly recomputed: O;
}

/**
 * A mismatch in words, outputs printed by `show` (their `Debug` form unless
 * given): `after record 1, id 1 is stored as .., but every record so far gives ..`.
 */
export function mismatchMessage<O>(
  m: Mismatch<O>,
  show: (output: O) => string = debugValue,
): string {
  return `after record ${m.record}, ${m.key} is stored as ${show(m.stored)}, but every record so far gives ${show(m.recomputed)}`;
}

/** What a projection derives: `O` of a `Projection<R, O>`. */
export type OutputOf<P> = P extends Projection<never, infer O> ? O : never;

/** What `checkIncremental` checks; `O` is what `projection` derives. */
export interface IncrementalCheck<
  R,
  P extends Projection<R, unknown>,
  Q extends Projection<R, unknown>,
  O = OutputOf<P>,
> {
  /** The projection under test. */
  readonly projection: P;
  /** Usually the same projection keeping everything it sees, so that nothing it reads has been evicted. */
  readonly reference: Q;
  /** The records, in log order. */
  readonly records: readonly R[];
  /** An output's key. */
  readonly key: (output: O) => string;
  /**
   * A stored key's output now, given both projections: `projection` to say
   * whether it still maintains the key, `reference` to recompute it.
   * `undefined` skips the key: one no longer maintained (evicted, or an
   * output made once and never revised).
   */
  readonly recompute: (projection: P, reference: Q, key: string) => O | undefined;
  /** How outputs are compared; by their `Debug` form unless given. */
  readonly equal?: (a: O, b: O) => boolean;
}

// The index of `key` in `sorted`, or where it would go.
function position(sorted: readonly string[], key: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] as string) < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Incremental equals from scratch: a projection that recomputes, after each
 * record, only the keys it judges the record to change must store for every
 * key what recomputing it from every record would give.
 *
 * Feeds each record to `projection` and to `reference`, keeps each key's
 * last output as the application stores it, and after each record asks
 * `recompute` for each stored key's output now, in key order. Returns the
 * first stored output that differs. Only keys the projection has output are
 * compared: one that outputs nothing passes, so a test checks that the keys
 * expected are output separately.
 *
 * A missed recomputation leaves a stale output; context evicted while a key
 * that reads it is still maintained makes a later recomputation lose facts.
 * Restart equivalence finds neither when the restarted pass is wrong the
 * same way as the uninterrupted one.
 */
export function checkIncremental<
  R,
  P extends Projection<R, unknown>,
  Q extends Projection<R, unknown>,
>(check: IncrementalCheck<R, P, Q>): CheckResult<Mismatch<OutputOf<P>>> {
  type O = OutputOf<P>;
  const { projection, reference, records, key, recompute } = check;
  const equal = check.equal ?? structuralEqual;
  const stored = new Map<string, O>();
  // The stored keys in code-unit order, so that the first mismatch reported
  // is the same as the other ports' sorted maps report.
  const keys: string[] = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index] as R;
    const out = projection.process(record) as readonly O[];
    reference.process(record);
    for (const output of out) {
      const k = key(output);
      if (!stored.has(k)) keys.splice(position(keys, k), 0, k);
      stored.set(k, output);
    }
    for (const k of keys) {
      const last = stored.get(k) as O;
      const now = recompute(projection, reference, k);
      if (now !== undefined && !equal(now, last)) {
        return { ok: false, error: { record: index, key: k, stored: last, recomputed: now } };
      }
    }
  }
  return held;
}

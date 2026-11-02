// The requests a component waits on, kept in its State: for each, what it
// needs to handle the answer, and an optional deadline.
//
// The first of the answer and the deadline to arrive takes the request
// (`take`); whatever comes after finds nothing and is stale, which is how a
// reducer tells a late answer, a duplicate, or a timer for a request already
// answered from the one it waits for.
//
// Deadlines are kept two ways: one timer per request, pinned to its ID,
// whose Event calls `take` like an answer does; or one timer for the
// earliest deadline (`nextDeadline`), which, when it fires, `expire`s every
// request whose deadline has come.
//
// A table is a value, like the rest of State: each change returns a new one.
// Requests are kept in ID order, the order they were made in a Store's run,
// in a sorted array: the tables a component keeps are small, and a copy on
// change keeps every older State intact.

import { debugCustom, debugValue, int, option } from "./debug.ts";
import { RequestId, type Timestamp } from "./ids.ts";

interface Entry<V> {
  readonly request: RequestId;
  readonly value: V;
  readonly deadline: Timestamp | undefined;
}

/**
 * A table of the requests a component waits on, by request ID.
 *
 * `assert.deepStrictEqual` compares two tables by what they wait on, and
 * `JSON.stringify` writes the entries.
 */
export class Pending<V> {
  // Private to TypeScript only: a `#` field is one `deepStrictEqual` does
  // not compare, and two tables waiting on different requests were equal.
  private readonly waiting: readonly Entry<V>[];

  private constructor(entries: readonly Entry<V>[]) {
    this.waiting = entries;
  }

  // Made on first use, not by a static initializer: the compiler's
  // JavaScript runs such an initializer before the alias it gives the class
  // is assigned, and installed code failed to load.
  static #empty: Pending<never> | undefined;

  /** A table waiting on nothing. */
  static empty<V>(): Pending<V> {
    Pending.#empty ??= new Pending<never>([]);
    return Pending.#empty;
  }

  // The position of `request`, or where it would go: (-position - 1).
  #find(request: RequestId): number {
    let lo = 0;
    let hi = this.waiting.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const c = RequestId.compare((this.waiting[mid] as Entry<V>).request, request);
      if (c === 0) return mid;
      if (c < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return -lo - 1;
  }

  #without(at: number): Pending<V> {
    const entries = this.waiting.slice();
    entries.splice(at, 1);
    return entries.length === 0 ? Pending.empty() : new Pending(entries);
  }

  /**
   * Waits on `request`, with `value`, until its answer is taken, or
   * `deadline` comes. A request already waited on is replaced.
   */
  add(request: RequestId, value: V, deadline?: Timestamp): Pending<V> {
    const at = this.#find(request);
    const entries = this.waiting.slice();
    const entry = { request, value, deadline };
    if (at >= 0) entries[at] = entry;
    else entries.splice(-at - 1, 0, entry);
    return new Pending(entries);
  }

  /**
   * An answer, or a timer pinned to `request`, arrived: the request's value
   * and the table without it. `undefined` when it is stale: taken already,
   * expired, cancelled, or never waited on here. It does not compare the
   * timer's time with the deadline: a real timer keeps its own clock, and a
   * skew must not drop a timeout.
   */
  take(request: RequestId): readonly [V, Pending<V>] | undefined {
    const at = this.#find(request);
    if (at < 0) return undefined;
    return [(this.waiting[at] as Entry<V>).value, this.#without(at)];
  }

  /** Stops waiting on `request` without an answer; a later answer is stale. */
  cancel(request: RequestId): Pending<V> {
    const at = this.#find(request);
    return at < 0 ? this : this.#without(at);
  }

  /** Stops waiting on every request `keep` rejects, such as every request of a piece of work that ended. */
  retain(keep: (request: RequestId, value: V) => boolean): Pending<V> {
    const entries = this.waiting.filter((e) => keep(e.request, e.value));
    return entries.length === this.waiting.length ? this : new Pending(entries);
  }

  /**
   * Stops waiting on every request, such as when a new one replaces the one
   * in flight: `clear`, then `add` the new request, and the old answer is
   * stale.
   */
  clear(): Pending<V> {
    return Pending.empty();
  }

  /**
   * Takes every request whose deadline has come by `now`, in deadline
   * order, then request order: those due, and the table without them.
   */
  expire(now: Timestamp): readonly [ReadonlyArray<readonly [RequestId, V]>, Pending<V>] {
    const due = this.waiting.filter((e) => e.deadline !== undefined && e.deadline <= now);
    if (due.length === 0) return [[], this];
    // A stable sort keeps request order among equal deadlines.
    due.sort((a, b) => (a.deadline as number) - (b.deadline as number));
    const left = this.waiting.filter((e) => e.deadline === undefined || e.deadline > now);
    return [
      due.map((e) => [e.request, e.value] as const),
      left.length === 0 ? Pending.empty() : new Pending(left),
    ];
  }

  /** The earliest deadline of the requests waited on, for one timer armed at a time. */
  nextDeadline(): Timestamp | undefined {
    let next: Timestamp | undefined;
    for (const e of this.waiting) {
      if (e.deadline !== undefined && (next === undefined || e.deadline < next)) next = e.deadline;
    }
    return next;
  }

  /** The deadline of `request`, if it is waited on and has one. */
  deadline(request: RequestId): Timestamp | undefined {
    const at = this.#find(request);
    return at < 0 ? undefined : (this.waiting[at] as Entry<V>).deadline;
  }

  /** Whether `request` is waited on. */
  has(request: RequestId): boolean {
    return this.#find(request) >= 0;
  }

  /** The value of `request`, if it is waited on. */
  get(request: RequestId): V | undefined {
    const at = this.#find(request);
    return at < 0 ? undefined : (this.waiting[at] as Entry<V>).value;
  }

  /** `request`'s value changed by `f`, if it is waited on. */
  update(request: RequestId, f: (value: V) => V): Pending<V> {
    const at = this.#find(request);
    if (at < 0) return this;
    const entries = this.waiting.slice();
    const e = entries[at] as Entry<V>;
    entries[at] = { request: e.request, value: f(e.value), deadline: e.deadline };
    return new Pending(entries);
  }

  /** How many requests are waited on. */
  get size(): number {
    return this.waiting.length;
  }

  /** Whether none is. */
  isEmpty(): boolean {
    return this.waiting.length === 0;
  }

  /** The requests waited on and their values, in request order. */
  entries(): ReadonlyArray<readonly [RequestId, V]> {
    return this.waiting.map((e) => [e.request, e.value] as const);
  }

  /** Their values, in request order. */
  values(): readonly V[] {
    return this.waiting.map((e) => e.value);
  }

  /** Whether both wait on the same requests, with equal values and the same deadlines. */
  equals(other: Pending<V>, equal: (a: V, b: V) => boolean = Object.is): boolean {
    const a = this.waiting;
    const b = other.waiting;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i] as Entry<V>;
      const y = b[i] as Entry<V>;
      if (!x.request.equals(y.request) || x.deadline !== y.deadline || !equal(x.value, y.value)) {
        return false;
      }
    }
    return true;
  }

  /** For `JSON.stringify`: the entries in request order, `{ request, value, deadline }`. */
  toJSON(): ReadonlyArray<{
    readonly request: RequestId;
    readonly value: V;
    readonly deadline: Timestamp | undefined;
  }> {
    return this.waiting;
  }

  /** In Rust's `Debug` form, as the Rust port prints a `Pending`. */
  [debugCustom](): string {
    const entries = this.waiting.map(
      (e) =>
        `${e.request[debugCustom]()}: Entry { value: ${debugValue(e.value)}, deadline: ${option(int, e.deadline)} }`,
    );
    return `Pending { entries: {${entries.join(", ")}} }`;
  }
}

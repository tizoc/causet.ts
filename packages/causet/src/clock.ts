// The execution clock. It belongs to the Store and is the only source of
// `meta.time`; Services keep their own clocks for their I/O. Readings are
// nanoseconds since 1970 and need not increase: the Store makes each
// execution's time `max(previous, now)`.

import type { Timestamp } from "./ids.ts";

/** A source of time for a Store. */
export interface Clock {
  /** Nanoseconds since the Unix epoch. */
  now(): Timestamp;
}

/**
 * A clock that moves only when told. The Store and the test share it, so a
 * test moves the Store's clock from outside.
 */
export class ManualClock implements Clock {
  #now: Timestamp;

  constructor(now: Timestamp) {
    this.#now = now;
  }

  now(): Timestamp {
    return this.#now;
  }

  /** Sets the reading. */
  set(now: Timestamp): void {
    this.#now = now;
  }

  /** Moves the reading forward by `by` nanoseconds. */
  advance(by: number): void {
    this.#now += by;
  }
}

/**
 * A correction to a system clock, in nanoseconds: positive when the
 * machine's clock is behind the true time. The application sets it as it
 * learns the machine's error; every later reading includes it.
 */
export class ClockOffset {
  #nanos: number;

  constructor(nanos = 0) {
    this.#nanos = nanos;
  }

  get nanos(): number {
    return this.#nanos;
  }

  set(nanos: number): void {
    this.#nanos = nanos;
  }
}

/** How much monotonic time passes between two readings of the wall clock. */
const wallCheckNanos = 1_000_000;

/**
 * The least the wall clock must gain on the monotonic clock between two
 * readings to count as a sleep: far more than sampling error, far less than
 * a device's sleep.
 */
const minSleepNanos = 100_000_000;

/** What `clockOfReadings` reads. */
export interface Readings {
  /** The wall clock, in nanoseconds since the Unix epoch. */
  wall(): number;
  /** A monotonic clock, in nanoseconds from any origin. */
  monotonic(): number;
  /** A correction added to every reading. */
  offset?: ClockOffset;
}

function saturatingSub(a: number, b: number): number {
  return a > b ? a - b : 0;
}

/**
 * Nanoseconds since the Unix epoch, as near the real time as the machine
 * knows it: the wall clock at construction, plus the monotonic time elapsed
 * since, plus every stretch the monotonic clock missed (a sleep or suspend,
 * when the wall clock gained more). A wall clock stepped back is ignored,
 * and readings never go back. Tests give their own readings.
 */
export function clockOfReadings({ wall, monotonic, offset }: Readings): Clock {
  const before = monotonic();
  const startWall = wall();
  const startMonotonic = monotonic();
  let lastWall = startWall;
  let lastMonotonic = before;
  let missed = 0;
  return {
    now(): Timestamp {
      let m = monotonic();
      if (saturatingSub(m, lastMonotonic) >= wallCheckNanos) {
        const w = wall();
        const after = monotonic();
        const wallGained = saturatingSub(w, lastWall);
        const monotonicGained = saturatingSub(after, lastMonotonic);
        const ahead = saturatingSub(wallGained, monotonicGained);
        if (ahead >= minSleepNanos) missed += ahead;
        lastWall = w;
        lastMonotonic = m;
        m = after;
      }
      const real = startWall + saturatingSub(m, startMonotonic) + missed;
      return offset === undefined ? real : real + offset.nanos;
    },
  };
}

/** The wall clock in nanoseconds: whole milliseconds, as `Date.now` reads it. */
export function wallNanos(): number {
  return Date.now() * 1_000_000;
}

/** The monotonic clock in nanoseconds, from `performance.now()`. */
export function monotonicNanos(): number {
  return Math.round(performance.now() * 1_000_000);
}

/**
 * The machine's clock: real time in nanoseconds, never going back, with an
 * optional correction. A reading near 1.7e18 is exact to 256 ns, the
 * precision of a `number` there.
 */
export function systemClock(offset?: ClockOffset): Clock {
  return clockOfReadings(
    offset === undefined
      ? { wall: wallNanos, monotonic: monotonicNanos }
      : { wall: wallNanos, monotonic: monotonicNanos, offset },
  );
}

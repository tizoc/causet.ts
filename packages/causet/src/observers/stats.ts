// Execution statistics: counts and durations by category, type and kind,
// on one combined timeline.

import type { Timestamp } from "../ids.ts";
import type { Category } from "../meta.ts";
import type { Execution, Observer } from "../observe.ts";

/** Calls and durations in one duration range, in nanoseconds. */
export interface RangeStats {
  /** Executions charged to the range. */
  totalCalls: number;
  /** The sum of their charged durations. */
  totalDuration: number;
  /** The longest of them. */
  maxDuration: number;
}

/** The ranges' upper bounds, in nanoseconds, inclusive; the last range has none. */
export const DURATION_BOUNDS: readonly number[] = Object.freeze([
  1_000, 10_000, 50_000, 100_000, 500_000, 1_000_000, 5_000_000, 50_000_000,
]);

/** The ranges' names, in order, as the other ports name them. */
export const DURATION_RANGE_NAMES: readonly string[] = Object.freeze([
  "under_1_us",
  "under_10_us",
  "under_50_us",
  "under_100_us",
  "under_500_us",
  "under_1_ms",
  "under_5_ms",
  "under_50_ms",
  "above_50_ms",
]);

/**
 * Charged durations in nine ranges, from up to 1 µs to over 50 ms, in
 * nanoseconds. Its data is public, so it compares, copies and serializes as
 * plain data.
 */
export class DurationRanges {
  /** One entry per range, in the order of `DURATION_RANGE_NAMES`. */
  readonly ranges: RangeStats[];

  constructor() {
    this.ranges = DURATION_RANGE_NAMES.map(() => ({
      totalCalls: 0,
      totalDuration: 0,
      maxDuration: 0,
    }));
  }

  /** Durations charged one at a time, in nanoseconds. */
  static of(durations: Iterable<number>): DurationRanges {
    const ranges = new DurationRanges();
    for (const d of durations) ranges.add(d);
    return ranges;
  }

  /** Charges one execution of `duration` nanoseconds to its range. */
  add(duration: number): void {
    let i = 0;
    while (i < DURATION_BOUNDS.length && duration > (DURATION_BOUNDS[i] as number)) i++;
    const range = this.ranges[i] as RangeStats;
    range.totalCalls += 1;
    range.totalDuration += duration;
    if (duration > range.maxDuration) range.maxDuration = duration;
  }

  /** Adds `other`'s calls and durations to these. */
  merge(other: DurationRanges): void {
    this.ranges.forEach((mine, i) => {
      const theirs = other.ranges[i] as RangeStats;
      mine.totalCalls += theirs.totalCalls;
      mine.totalDuration += theirs.totalDuration;
      mine.maxDuration = Math.max(mine.maxDuration, theirs.maxDuration);
    });
  }

  /** A copy, which later charges to these do not change. */
  copy(): DurationRanges {
    const copy = new DurationRanges();
    copy.merge(this);
    return copy;
  }

  /** Executions across all ranges. */
  calls(): number {
    return this.ranges.reduce((sum, r) => sum + r.totalCalls, 0);
  }

  /** Their total duration. */
  totalDuration(): number {
    return this.ranges.reduce((sum, r) => sum + r.totalDuration, 0);
  }

  /** The longest of them; 0 with none. */
  maxDuration(): number {
    return this.ranges.reduce((max, r) => Math.max(max, r.maxDuration), 0);
  }
}

/** Durations by type name, then kind. */
export type ByType = ReadonlyMap<string, ReadonlyMap<string, DurationRanges>>;

/**
 * The statistics so far: for each category, by type name then kind, both in
 * sorted order. Serving it is the application's business.
 */
export interface StatsSnapshot {
  readonly actions: ByType;
  readonly effects: ByType;
  readonly events: ByType;
}

type Table = Map<string, Map<string, DurationRanges>>;

// Sorted by code unit, never by locale, so that every run and every
// machine iterates a snapshot in the same order.
function byName<V>(a: readonly [string, V], b: readonly [string, V]): number {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}

function snapshotOf(table: Table): ByType {
  const out = new Map<string, ReadonlyMap<string, DurationRanges>>();
  for (const [type, kinds] of [...table].sort(byName)) {
    out.set(
      type,
      new Map([...kinds].sort(byName).map(([kind, ranges]) => [kind, ranges.copy()] as const)),
    );
  }
  return out;
}

/**
 * Execution counts and durations by category, type and kind.
 *
 * Durations use one combined timeline: each execution, whatever its
 * category, is charged from its start until the next execution starts. That
 * is a scheduler attribution interval, not handler self-time. An execution
 * is counted when it is charged, so the latest one stays out until another
 * starts.
 */
export class Stats implements Observer {
  readonly #tables: ReadonlyMap<Category, Table> = new Map<Category, Table>([
    ["action", new Map()],
    ["effect", new Map()],
    ["event", new Map()],
  ]);
  // The open execution: its table, names and start time. Kept as fields, so
  // that a start allocates nothing once its kind has a slot.
  #open: Table | undefined;
  #type = "";
  #kind = "";
  #started: Timestamp = 0;

  #start(e: Execution): void {
    const now = e.meta.time;
    const open = this.#open;
    if (open !== undefined) {
      let kinds = open.get(this.#type);
      if (kinds === undefined) {
        kinds = new Map();
        open.set(this.#type, kinds);
      }
      let ranges = kinds.get(this.#kind);
      if (ranges === undefined) {
        ranges = new DurationRanges();
        kinds.set(this.#kind, ranges);
      }
      ranges.add(Math.max(0, now - this.#started));
    }
    this.#open = this.#tables.get(e.category);
    this.#type = e.message;
    this.#kind = e.kind;
    this.#started = now;
  }

  actionStart(e: Execution): void {
    this.#start(e);
  }

  effectStart(e: Execution): void {
    this.#start(e);
  }

  eventStart(e: Execution): void {
    this.#start(e);
  }

  /** The statistics so far, copied: later executions do not change it. */
  snapshot(): StatsSnapshot {
    const table = (c: Category): Table => this.#tables.get(c) as Table;
    return {
      actions: snapshotOf(table("action")),
      effects: snapshotOf(table("effect")),
      events: snapshotOf(table("event")),
    };
  }
}

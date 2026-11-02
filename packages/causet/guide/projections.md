The causet guide's TypeScript examples for its projections page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

The warm-up and restart examples repeat the first one's projection and log
in hidden lines (`# `), as the Rust examples do; the guide shows them once.

<!-- snippet: bursts -->
```ts
import assert from "node:assert/strict";
import { type Projection, Projector } from "causet/projection";

export const MINUTE = 60_000;

/** A stored report: a source failed, at an event time. */
export interface Failed {
  readonly at: number;
  readonly source: string;
}

/** A source failed three times or more within a minute. */
export interface Burst {
  readonly key: string;
  readonly failures: number;
}

export class Bursts implements Projection<Failed, Burst> {
  readonly name: string = "bursts";
  readonly retentionMs: number = MINUTE;
  /**
   * The newest event time seen: records can arrive late, so the window is
   * measured from here, never from the record at hand.
   */
  #newest = 0;
  /** Each source's failures within the window. */
  #recent = new Map<string, number[]>();

  process(failed: Failed): Burst[] {
    this.#newest = Math.max(this.#newest, failed.at);
    const times = [...(this.#recent.get(failed.source) ?? []), failed.at];
    this.#recent.set(failed.source, times);
    const failures = times.filter((t) => t <= failed.at && t + MINUTE >= failed.at).length;
    const out = failures >= 3 ? [{ key: `${failed.source}@${failed.at}`, failures }] : [];
    // Keep only the window: what a warm-up would feed back.
    const horizon = Math.max(0, this.#newest - MINUTE);
    const kept = new Map<string, number[]>();
    for (const [source, times] of this.#recent) {
      const recent = times.filter((t) => t >= horizon);
      if (recent.length > 0) kept.set(source, recent);
    }
    this.#recent = kept;
    return out;
  }
}

/** A projector of one projection, made by `make`. */
export const fresh = (make: () => Projection<Failed, Burst>) => (): Projector<Failed, Burst> => {
  const projector = new Projector<Failed, Burst>((failed) => failed.at);
  projector.add(make());
  return projector;
};

export const log: Failed[] = (
  [
    [0, "db"],
    [40_000, "db"],
    [70_000, "db"],
    [80_000, "cache"],
    [100_000, "db"],
  ] as const
).map(([at, source]) => ({ at, source }));

const projector = fresh(() => new Bursts())();
const out = log.map((failed) => projector.process(failed));
// At 70 s, the failure at 0 is more than a minute old: only at 100 s are
// there three within a minute.
assert.deepEqual(out, [[], [], [], [], [{ key: "db@100000", failures: 3 }]]);
```

<!-- snippet: warm-up -->
```ts
import assert from "node:assert/strict";
# import { type Projection, Projector } from "causet/projection";
#
# export const MINUTE = 60_000;
#
# /** A stored report: a source failed, at an event time. */
# export interface Failed {
#   readonly at: number;
#   readonly source: string;
# }
#
# /** A source failed three times or more within a minute. */
# export interface Burst {
#   readonly key: string;
#   readonly failures: number;
# }
#
# export class Bursts implements Projection<Failed, Burst> {
#   readonly name: string = "bursts";
#   readonly retentionMs: number = MINUTE;
#   /**
#    * The newest event time seen: records can arrive late, so the window is
#    * measured from here, never from the record at hand.
#    */
#   #newest = 0;
#   /** Each source's failures within the window. */
#   #recent = new Map<string, number[]>();
#
#   process(failed: Failed): Burst[] {
#     this.#newest = Math.max(this.#newest, failed.at);
#     const times = [...(this.#recent.get(failed.source) ?? []), failed.at];
#     this.#recent.set(failed.source, times);
#     const failures = times.filter((t) => t <= failed.at && t + MINUTE >= failed.at).length;
#     const out = failures >= 3 ? [{ key: `${failed.source}@${failed.at}`, failures }] : [];
#     // Keep only the window: what a warm-up would feed back.
#     const horizon = Math.max(0, this.#newest - MINUTE);
#     const kept = new Map<string, number[]>();
#     for (const [source, times] of this.#recent) {
#       const recent = times.filter((t) => t >= horizon);
#       if (recent.length > 0) kept.set(source, recent);
#     }
#     this.#recent = kept;
#     return out;
#   }
# }
#
# /** A projector of one projection, made by `make`. */
# export const fresh = (make: () => Projection<Failed, Burst>) => (): Projector<Failed, Burst> => {
#   const projector = new Projector<Failed, Burst>((failed) => failed.at);
#   projector.add(make());
#   return projector;
# };
#
# export const log: Failed[] = (
#   [
#     [0, "db"],
#     [40_000, "db"],
#     [70_000, "db"],
#     [80_000, "cache"],
#     [100_000, "db"],
#   ] as const
# ).map(([at, source]) => ({ at, source }));

// The process restarts with its cursor past the first four records, the
// latest of them at 80 s.
const stored = log.slice(0, 4);
const next = log[4]!;
let projector = fresh(() => new Bursts())();
// A minute of context: read the stored log from 20 s on, and feed it back
// in log order. What the projection derives meanwhile is dropped.
const from = projector.warmUpFrom(80_000)!;
assert.equal(from, 20_000);
for (const failed of stored.filter((failed) => failed.at >= from)) projector.warm(failed);
// The failures at 40 s and 70 s are back in context.
assert.deepEqual(projector.process(next), [{ key: "db@100000", failures: 3 }]);

// The same, for a log held in memory.
projector = fresh(() => new Bursts())();
projector.warmUp(stored);
assert.equal(projector.process(next).length, 1);
```

<!-- snippet: check-restarts -->
```ts
import assert from "node:assert/strict";
import { checkRestarts } from "causet/projection";
# import { type Projection, Projector } from "causet/projection";
#
# export const MINUTE = 60_000;
#
# /** A stored report: a source failed, at an event time. */
# export interface Failed {
#   readonly at: number;
#   readonly source: string;
# }
#
# /** A source failed three times or more within a minute. */
# export interface Burst {
#   readonly key: string;
#   readonly failures: number;
# }
#
# export class Bursts implements Projection<Failed, Burst> {
#   readonly name: string = "bursts";
#   readonly retentionMs: number = MINUTE;
#   /**
#    * The newest event time seen: records can arrive late, so the window is
#    * measured from here, never from the record at hand.
#    */
#   #newest = 0;
#   /** Each source's failures within the window. */
#   #recent = new Map<string, number[]>();
#
#   process(failed: Failed): Burst[] {
#     this.#newest = Math.max(this.#newest, failed.at);
#     const times = [...(this.#recent.get(failed.source) ?? []), failed.at];
#     this.#recent.set(failed.source, times);
#     const failures = times.filter((t) => t <= failed.at && t + MINUTE >= failed.at).length;
#     const out = failures >= 3 ? [{ key: `${failed.source}@${failed.at}`, failures }] : [];
#     // Keep only the window: what a warm-up would feed back.
#     const horizon = Math.max(0, this.#newest - MINUTE);
#     const kept = new Map<string, number[]>();
#     for (const [source, times] of this.#recent) {
#       const recent = times.filter((t) => t >= horizon);
#       if (recent.length > 0) kept.set(source, recent);
#     }
#     this.#recent = kept;
#     return out;
#   }
# }
#
# /** A projector of one projection, made by `make`. */
# export const fresh = (make: () => Projection<Failed, Burst>) => (): Projector<Failed, Burst> => {
#   const projector = new Projector<Failed, Burst>((failed) => failed.at);
#   projector.add(make());
#   return projector;
# };
#
# export const log: Failed[] = (
#   [
#     [0, "db"],
#     [40_000, "db"],
#     [70_000, "db"],
#     [80_000, "cache"],
#     [100_000, "db"],
#   ] as const
# ).map(([at, source]) => ({ at, source }));

/** The planted bug: it reads a minute back, but says it keeps 30 seconds. */
class Short extends Bursts {
  override readonly name = "short bursts";
  override readonly retentionMs = 30_000;
}

// Restart before every record but the first, one after another.
const restarts = log.map((_, i) => i).slice(1);
assert.deepEqual(checkRestarts(fresh(() => new Bursts()), log, restarts), { ok: true });
// Restarted at 80 s, the short one warms up from 50 s on, and misses the
// failure at 40 s.
assert.deepEqual(checkRestarts(fresh(() => new Short()), log, restarts), {
  ok: false,
  error: {
    restart: 4,
    record: 4,
    expected: [{ key: "db@100000", failures: 3 }],
    actual: [],
  },
});
```

<!-- snippet: check-incremental -->
```ts
import assert from "node:assert/strict";
import { SortedMap } from "causet";
import { checkIncremental, type Projection } from "causet/projection";

const MINUTE = 60_000;

interface Seen {
  readonly at: number;
  readonly id: number;
}

/** How many times an id was seen within a minute of the newest sighting. */
interface Recent {
  readonly key: string;
  readonly count: number;
}

class Counts implements Projection<Seen, Recent> {
  readonly name = "recent";
  newest = 0;
  seen = SortedMap.empty<number, readonly number[]>();
  /** The planted bug: recomputes only the record's own id. */
  readonly careless: boolean;

  constructor(careless = false) {
    this.careless = careless;
  }

  count(id: number): number {
    return (this.seen.get(id) ?? []).filter((at) => at + MINUTE >= this.newest).length;
  }

  counts(): Map<number, number> {
    return new Map(this.seen.keys().map((id) => [id, this.count(id)]));
  }

  process(seen: Seen): Recent[] {
    const before = this.counts();
    this.newest = Math.max(this.newest, seen.at);
    this.seen = this.seen.set(seen.id, [...(this.seen.get(seen.id) ?? []), seen.at]);
    // Every id whose count this record changed.
    const out: Recent[] = [];
    for (const [id, count] of this.counts()) {
      const judged = !this.careless || id === seen.id;
      if (judged && before.get(id) !== count) out.push({ key: String(id), count });
    }
    return out;
  }
}

// From scratch: the reference's count for the key.
const recompute = (_: Counts, reference: Counts, key: string): Recent | undefined => {
  const id = Number(key);
  return reference.seen.has(id) ? { key, count: reference.count(id) } : undefined;
};
const log: Seen[] = [
  [0, 1],
  [10_000, 2],
  [70_000, 2],
].map(([at, id]) => ({ at: at!, id: id! }));
const records = log;
const key = (r: Recent) => r.key;

assert.deepEqual(
  checkIncremental({ projection: new Counts(), reference: new Counts(), records, key, recompute }),
  { ok: true },
);
const careless = new Counts(true);
const result = checkIncremental({
  projection: careless,
  reference: new Counts(),
  records,
  key,
  recompute,
});
assert(!result.ok);
const mismatch = result.error;
// At 70 s, id 1's sighting at 0 is past the minute: it is stored as 1.
assert.deepEqual(
  [mismatch.record, mismatch.key, mismatch.stored.count, mismatch.recomputed.count],
  [2, "1", 1, 0],
);
```

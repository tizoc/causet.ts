// Restart equivalence on generated logs (the Rust port's
// causet-projection/tests/restarts.rs, its generated half): a block
// adoption projection, with records arriving late and out of order, keeps
// it; a retention shorter than its context, and a warm-up that re-sorts the
// log by event time while live processing keeps log order, break it, and
// the check finds and shrinks each. Then the crate's documented example,
// under generated logs: its hand-picked logs missed a late record that
// broke it.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  checkRestarts,
  checkRestartsWith,
  differenceMessage,
  type Projection,
  Projector,
} from "../../src/projection/index.ts";
import { check, type Rng, replay, search } from "../../src/test/index.ts";
import { MINUTE, Repeats, type Seen } from "./repeats.ts";

/** How long a produced block waits for its adoption, in event time. */
const WINDOW = 50;

interface Rec {
  readonly time: number;
  readonly kind: "produced" | "adopted";
  readonly block: number;
}

/** A produced block's fate. */
interface Placement {
  readonly key: string;
  readonly adopted: boolean;
}

/**
 * Places each produced block: adopted if its adoption arrives while it is
 * pending, orphaned once the newest event time seen is a window past it.
 */
class Adoption implements Projection<Rec, Placement> {
  readonly name = "adoption";
  readonly retentionMs: number;
  /** The newest event time seen. */
  #now = 0;
  /** Pending blocks, by block, with their time. */
  readonly #pending = new Map<number, number>();

  constructor(retention: number) {
    this.retentionMs = retention;
  }

  process(record: Rec): Placement[] {
    const place = (block: number, adopted: boolean): Placement => ({
      key: `block ${block}`,
      adopted,
    });
    const out: Placement[] = [];
    this.#now = Math.max(this.#now, record.time);
    const horizon = Math.max(0, this.#now - WINDOW);
    if (record.kind === "produced") {
      // Too old to wait for: never pending.
      if (record.time >= horizon) this.#pending.set(record.block, record.time);
    } else if (this.#pending.delete(record.block)) {
      out.push(place(record.block, true));
    }
    // In block order, as the other ports' sorted map gives them.
    const expired = [...this.#pending]
      .filter(([, t]) => t < horizon)
      .map(([b]) => b)
      .sort((a, b) => a - b);
    for (const block of expired) {
      this.#pending.delete(block);
      out.push(place(block, false));
    }
    return out;
  }
}

function projector(retention: number): Projector<Rec, Placement> {
  const p = new Projector<Rec, Placement>((r) => r.time);
  p.add(new Adoption(retention));
  return p;
}

/**
 * A log: blocks produced as time goes on, some adopted a little later, each
 * record arriving after a delay, so the log is in arrival order, not event
 * order; and restarts, each at some step's arrival. A step's choices are
 * drawn together, so shrinking that deletes them deletes the step.
 */
function generate(rng: Rng): { log: Rec[]; restarts: number[] } {
  let time = 0;
  let next = 0;
  const produced: number[] = [];
  const arrivals: Array<{ arrival: number; step: number; record: Rec }> = [];
  const restartTimes: number[] = [];
  while (rng.more()) {
    time += rng.below(30);
    let record: Rec;
    if (produced.length === 0 || !rng.chance(1, 2)) {
      produced.push(next);
      next += 1;
      record = { time, kind: "produced", block: next - 1 };
    } else {
      // Counted back from the newest, so deleting an older step while
      // shrinking does not change which block this adopts.
      const block = produced[produced.length - 1 - rng.below(produced.length)] as number;
      record = { time, kind: "adopted", block };
    }
    const arrival = time + rng.below(40);
    if (rng.chance(1, 4)) restartTimes.push(arrival);
    arrivals.push({ arrival, step: arrivals.length, record });
  }
  arrivals.sort((a, b) => a.arrival - b.arrival || a.step - b.step);
  // A restart at time t: before the first record arriving at t or later.
  const restarts = restartTimes.map((t) => arrivals.filter((a) => a.arrival < t).length);
  return { log: arrivals.map((a) => a.record), restarts };
}

/** The log a list of choices makes. */
function logOf(choices: readonly number[]): Rec[] {
  return replay(choices, (rng) => generate(rng).log);
}

const quick = { runs: 300 };

describe("restarts on generated logs", () => {
  test("a projection whose retention covers its context keeps restart equivalence", () => {
    check(quick, (rng) => {
      const { log, restarts } = generate(rng);
      const result = checkRestarts(() => projector(WINDOW), log, restarts);
      if (!result.ok) assert.fail(differenceMessage(result.error));
    });
  });

  test("a retention shorter than the context is found", () => {
    const found = search(quick, (rng) => {
      const { log, restarts } = generate(rng);
      const result = checkRestarts(() => projector(WINDOW / 2), log, restarts);
      if (!result.ok) assert.fail(differenceMessage(result.error));
    });
    assert.ok(found !== undefined, "a short retention breaks a restart");
    // Shrunk to a few records and a restart.
    const log = logOf(found.choices);
    assert.ok(log.length <= 4, JSON.stringify(log));
  });

  test("a warm-up sorted by event time is found", () => {
    // The warm-up reads the stored log in (timestamp, row) order while live
    // processing reads it in row order: a different order.
    const sortedWarmUp = (prefix: readonly Rec[]): Projector<Rec, Placement> => {
      const byTime = [...prefix].sort((a, b) => a.time - b.time);
      const p = projector(WINDOW);
      p.warmUp(byTime);
      return p;
    };
    const found = search(quick, (rng) => {
      const { log, restarts } = generate(rng);
      const result = checkRestartsWith(() => projector(WINDOW), sortedWarmUp, log, restarts);
      if (!result.ok) assert.fail(differenceMessage(result.error));
    });
    assert.ok(found !== undefined, "re-sorting the warm-up breaks a restart");
    const log = logOf(found.choices);
    assert.ok(log.length <= 4, JSON.stringify(log));
  });

  test("the documented example keeps restart equivalence with late records", () => {
    check(quick, (rng) => {
      let time = 0;
      const log: Seen[] = [];
      const restarts: number[] = [];
      while (rng.more()) {
        time += rng.below(40_000);
        // Some records arrive long after their time.
        const at = rng.chance(1, 4) ? Math.max(0, time - rng.below(3 * MINUTE)) : time;
        log.push({ at, id: rng.below(3) });
        if (rng.chance(1, 3)) restarts.push(log.length);
      }
      const fresh = (): Projector<Seen, string> => {
        const p = new Projector<Seen, string>((s) => s.at);
        p.add(new Repeats());
        return p;
      };
      const result = checkRestarts(fresh, log, restarts);
      if (!result.ok) assert.fail(differenceMessage(result.error));
    });
  });
});

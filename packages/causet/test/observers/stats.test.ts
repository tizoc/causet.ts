// Execution statistics on one combined timeline (the Rust port's
// tests/observe.rs, its Stats half).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ManualClock } from "../../src/index.ts";
import {
  DURATION_RANGE_NAMES,
  DurationRanges,
  type Execution,
  Stats,
  type StatsSnapshot,
} from "../../src/observers/index.ts";
import { fixture, inc, inline } from "../support/downloads.ts";

function ranges(durations: readonly number[]): DurationRanges {
  return DurationRanges.of(durations);
}

function at(
  snapshot: StatsSnapshot,
  category: keyof StatsSnapshot,
  type: string,
  kind: string,
): DurationRanges | undefined {
  return snapshot[category].get(type)?.get(kind);
}

describe("stats", () => {
  test("each execution is charged until the next one starts", () => {
    const clock = new ManualClock(1000);
    const f = fixture(inline, 4, { clock });
    const stats = new Stats();
    f.store.addObserver(stats);

    clock.set(2000);
    f.store.dispatchOrThrow(f.counter, inc); // 2000
    clock.set(2500);
    f.store.dispatchOrThrow(f.counter, inc); // 2500: the first Inc took 500
    clock.set(10_000);
    // 10000, and its Effect at 10000 too (the clock stands still).
    f.store.dispatchOrThrow(f.a, { kind: "downloader.fetch", url: "alpha" });
    clock.set(20_000);
    // The Event, Completed and Finished at 20000; Finished is still open.
    f.store.drainEvents(16);

    const snapshot = stats.snapshot();
    const counted = at(snapshot, "actions", "counter.action", "counter.inc");
    assert.deepEqual(counted, ranges([500, 7500]));
    assert.ok(counted !== undefined);
    assert.deepEqual(
      [counted.calls(), counted.totalDuration(), counted.maxDuration()],
      [2, 8000, 7500],
    );
    assert.deepEqual(
      [counted.ranges[0]?.totalCalls, counted.ranges[1]?.totalCalls],
      [1, 1],
      "under_1_us and under_10_us",
    );

    const downloader = snapshot.actions.get("downloader.action");
    assert.deepEqual(downloader?.get("downloader.fetch"), ranges([0]));
    assert.deepEqual(downloader?.get("downloader.completed"), ranges([0]));
    assert.ok(!downloader?.has("downloader.finished"), "the latest execution stays open");
    assert.deepEqual(
      at(snapshot, "effects", "downloader.effect", "downloader.effect.fetch"),
      ranges([10_000]),
    );
    assert.deepEqual(at(snapshot, "events", "download.event", "download.done"), ranges([0]));
  });

  test("durations fall into their buckets", () => {
    const all = ranges([
      1_000, 1_001, 50_000, 100_000, 500_000, 1_000_000, 5_000_000, 50_000_000, 50_000_001,
    ]);
    assert.deepEqual(
      all.ranges.map((r) => r.totalCalls),
      [1, 1, 1, 1, 1, 1, 1, 1, 1],
    );
    assert.equal(all.maxDuration(), 50_000_001);
    assert.equal(DURATION_RANGE_NAMES.length, all.ranges.length);
  });

  // Rust slots kinds by the address of their `&'static str` names and
  // merges equal names in the snapshot; here names are values, so equal
  // names made apart are one entry from the start.
  test("equal names made apart are one entry", () => {
    const stats = new Stats();
    for (const time of [10, 20, 50]) {
      // Built at run time, so each start has its own string objects.
      const message = ["x", "action"].join(".");
      const kind = ["x", "go"].join(".");
      const e: Execution = {
        category: "action",
        path: "/",
        instance: 1n,
        message,
        kind,
        meta: { id: time, depth: 1, time, origin: undefined },
        answers: undefined,
      };
      stats.actionStart(e);
    }
    assert.deepEqual(at(stats.snapshot(), "actions", "x.action", "x.go"), ranges([10, 30]));
  });

  test("a snapshot is sorted by type then kind, and later executions leave it alone", () => {
    const stats = new Stats();
    const start = (message: string, kind: string, time: number): void =>
      stats.actionStart({
        category: "action",
        path: "/",
        instance: 1n,
        message,
        kind,
        meta: { id: time, depth: 1, time, origin: undefined },
        answers: undefined,
      });
    start("b.action", "b.two", 0);
    start("b.action", "b.one", 1);
    start("a.action", "a.one", 2);
    start("a.action", "a.one", 3);
    const snapshot = stats.snapshot();
    assert.deepEqual([...snapshot.actions.keys()], ["a.action", "b.action"]);
    assert.deepEqual([...(snapshot.actions.get("b.action")?.keys() ?? [])], ["b.one", "b.two"]);

    start("a.action", "a.one", 10);
    assert.deepEqual(at(snapshot, "actions", "a.action", "a.one"), ranges([1]));
  });
});

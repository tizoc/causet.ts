// What generation found in chain placement, each as the shortest story that
// shows it.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkIncremental,
  checkRestarts,
  differenceMessage,
  mismatchMessage,
  Projector,
} from "causet/projection";
import {
  ChainPlacement,
  CONTEXT_RETENTION_MS,
  type Event,
  type Output,
  outputKey,
  type Record,
  type Status,
  sameOutput,
  showOutput,
  timeMs,
} from "../src/index.ts";

function record(sender: string, eventId: number, timestampMs: number, event: Event): Record {
  return { sender, runId: "run", eventId, timestampMs, event };
}

function adopted(hash: string, parentHash: string, height: number): Event {
  return { kind: "tip_adopted", tip: { blockHash: hash, parentHash, height, globalSlot: height } };
}

function produced(at: number, hash: string, parentHash: string, height: number): Event {
  return {
    kind: "produced",
    block: {
      producedAtMs: at,
      blockHash: hash,
      parentHash,
      blockHeight: height,
      globalSlot: height,
    },
  };
}

const other: Event = { kind: "other" };

function outputs(log: readonly Record[]): Output[] {
  const projection = new ChainPlacement();
  return log.flatMap((r) => projection.process(r));
}

/** The canonical placements finalized, by block. */
function finalizedCanonical(out: readonly Output[]): string[] {
  const hashes: string[] = [];
  for (const o of out) {
    if (o.kind === "finalized" && o.finalized.chainPlacement.canonical) {
      hashes.push(o.finalized.chainPlacement.blockHash);
    }
  }
  return hashes;
}

// Finality comes from chain progress, but a slot's ranking can still change
// after it: a competitor whose production report arrives late, with a later
// external adoption, is finalized canonical beside the block already
// finalized canonical for the same slot. The original behaves so; this pins
// it.
test("a late production report finalizes a second canonical block for its slot", () => {
  const log = [
    record("a", 1, 1_000, adopted("parent", "root", 1)),
    // B is produced, adopted by an observer, and settled by progress.
    record("b", 1, 5_000, produced(5_000, "B", "parent", 2)),
    record("observer", 1, 5_500, adopted("B", "parent", 2)),
    // A's adoption by another observer arrives, later than B's...
    record("watcher", 1, 6_000, adopted("A", "parent", 2)),
    record("observer", 2, 15_000, adopted("next", "B", 4)),
    // ...and A's own production report only now.
    record("a", 2, 4_900, produced(4_900, "A", "parent", 2)),
  ];
  assert.deepEqual(finalizedCanonical(outputs(log)), ["B", "A"]);
});

// Context is evicted 15 minutes behind the newest event time, but a block
// kept that long reads context up to 5 minutes before it. When the newest
// time jumps ahead, a kept block's parent reports are gone; a late, older
// parent report then recomputes it from less than it had, and its stored
// status loses the newer report: with the original's eviction, the last
// status names the report at 1,000. Section 25.7 of the design keeps
// context as far back as a kept block reads.
test("a kept block is not recomputed from evicted context", () => {
  const minute = 60_000;
  const log = [
    record("a", 1, 0, adopted("parent", "root", 1)),
    record("b", 1, 4_000, adopted("parent", "root", 1)),
    record("a", 2, 3 * minute, produced(3 * minute, "block", "parent", 2)),
    // The newest time jumps 12 minutes past the block.
    record("c", 1, 15 * minute + 30_000, adopted("far", "elsewhere", 9)),
    // A late and older report of the parent.
    record("c", 2, 1_000, adopted("parent", "root", 1)),
  ];
  const parentSeenAt: Array<number | undefined> = [];
  for (const o of outputs(log)) {
    if (o.kind === "status" && o.status.produced.blockHash === "block") {
      parentSeenAt.push(o.status.parentSeenAtMs);
    }
  }
  assert.equal(
    parentSeenAt.at(-1),
    4_000,
    `the newest parent report stays the block's: ${JSON.stringify(parentSeenAt)}`,
  );
});

/** What the projection stores agrees with every record so far. */
function agreesWithEveryRecord(log: readonly Record[]): void {
  const checked = checkIncremental({
    projection: new ChainPlacement(),
    reference: ChainPlacement.unbounded(),
    records: log,
    key: outputKey,
    recompute: (kept, everything, key) =>
      kept.statusNow(key) === undefined ? undefined : everything.statusNow(key),
    equal: sameOutput,
  });
  assert.ok(checked.ok, checked.ok ? "" : mismatchMessage(checked.error, showOutput));
}

function competing(at: number, hash: string): Event {
  return {
    kind: "produced",
    block: { producedAtMs: at, blockHash: hash, parentHash: "P", blockHeight: 2, globalSlot: 2 },
  };
}

// Regression: a kept block's competitors are part of what it reads. A,
// produced a second before B, leaves the kept blocks first; a later
// recompute of B must still count it.
test("a kept block keeps the competitor its rank depends on", () => {
  agreesWithEveryRecord([
    record("producer-a", 1, 0, competing(0, "A")),
    record("producer-b", 1, 1_000, competing(1_000, "B")),
    record("clock", 1, CONTEXT_RETENTION_MS + 500, other),
    record("observer", 1, 500, adopted("P", "root", 1)),
  ]);
});

// Regression: an adoption of A, inside A's adoption window but past B's
// marking window, changes B's rank: B is recomputed too.
test("adopting a block recomputes the other blocks of its slot", () => {
  agreesWithEveryRecord([
    record("producer-b", 1, 0, competing(0, "B")),
    record("producer-a", 1, 1_000, competing(1_000, "A")),
    record("observer", 1, 300_500, adopted("A", "P", 2)),
  ]);
});

// Regression: competitors up to five minutes apart compete. A, five minutes
// older than B, leaves the kept blocks first; B, still kept, must keep
// counting it. (Generation made competitors at most a couple of seconds
// apart, so it passed with them kept 3 seconds.)
test("a competitor five minutes older stays a competitor", () => {
  agreesWithEveryRecord([
    record("producer-a", 1, 0, competing(0, "A")),
    record("producer-b", 1, 300_000, competing(300_000, "B")),
    record("clock", 1, CONTEXT_RETENTION_MS + 200_000, other),
    record("observer", 1, 299_000, adopted("P", "root", 1)),
  ]);
});

// Regression: a competitor five minutes older than a kept block, adopted a
// second before its own production, within the clock skew: that adoption is
// still read, so it is kept the skew longer than the window.
test("a competitor's early adoption stays in context", () => {
  agreesWithEveryRecord([
    record("producer-a", 1, 10_000, competing(10_000, "A")),
    record("producer-b", 1, 310_000, competing(310_000, "B")),
    record("observer", 1, 9_000, adopted("A", "P", 2)),
    record("clock", 1, CONTEXT_RETENTION_MS + 310_000, other),
    record("observer", 2, 309_000, adopted("P", "root", 1)),
  ]);
});

// Regression: competitors ten seconds apart, and an adoption of A at the end
// of A's window, nine seconds past B's: B is recomputed.
test("adopting a competitor ten seconds newer recomputes the older", () => {
  agreesWithEveryRecord([
    record("producer-b", 1, 0, competing(0, "B")),
    record("producer-a", 1, 10_000, competing(10_000, "A")),
    record("observer", 1, 309_000, adopted("A", "P", 2)),
  ]);
});

/** The status a block was last output with, over `log`. */
function lastStatus(log: readonly Record[], hash: string): Status {
  const out = outputs(log);
  for (let i = out.length - 1; i >= 0; i--) {
    const o = out[i] as Output;
    if (o.kind === "status" && o.status.produced.blockHash === hash) return o.status;
  }
  throw new Error("a status");
}

// Regression: a production report timed three seconds before the production
// it claims, past the skew tolerance. Blocks were kept by production time
// and replayed by record time, so a warm-up missed A, and after a restart
// B's next status no longer counted it. A production is now read as no
// later than the tolerance after its report's own time: A as produced at
// 9,000, 301 seconds before B, so it competes with B in neither pass: the
// story above no longer happens, which is the fix.
test("a production claimed after its report competes alike after a restart", () => {
  const log = [
    record("producer-a", 1, 7_000, competing(10_000, "A")),
    record("producer-b", 1, 310_000, competing(310_000, "B")),
    record("clock", 1, CONTEXT_RETENTION_MS + 310_000, other),
    record("observer", 1, 309_000, adopted("P", "root", 1)),
  ];
  const fresh = (): Projector<Record, Output> => {
    const projector = new Projector<Record, Output>(timeMs);
    projector.add(new ChainPlacement());
    return projector;
  };
  const restarted = checkRestarts(fresh, log, [3], { equal: sameOutput });
  assert.ok(restarted.ok, restarted.ok ? "" : differenceMessage(restarted.error, showOutput));
  assert.equal(lastStatus(log, "B").slotBlockCount, 1, "A, read at 9,000, does not compete");
});

// Regression: no test or generated log had a production report timed after
// its production, so reading such a report differently passed every suite.
// (A producer times its report at the production; one timed later is no
// more than a projection must read alike.) Injected at 1,000, reported a
// minute later, adopted at 1,500: read at its production.
test("a production reported a minute late is read at its production", () => {
  const status = lastStatus(
    [
      record("observer", 1, 1_500, adopted("A", "P", 2)),
      record("producer", 1, 61_000, competing(1_000, "A")),
    ],
    "A",
  );
  assert.equal(status.produced.producedAtMs, 1_000);
  assert.equal(status.adoptionSenderCount, 1);
  assert.equal(status.firstAdoptedAtMs, 1_500);
});

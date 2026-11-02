// The projector's own contracts (the Rust port's
// causet-projection/tests/restarts.rs, its hand-written half) and the
// crate's documented example (the OCaml port's test/projection): an id seen
// again within a minute of its last sighting, under restarts after every
// record and with a record arriving long after its time.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  checkRestarts,
  differenceMessage,
  type Projection,
  Projector,
} from "../../src/projection/index.ts";
import { Repeats, type Seen, seen } from "./repeats.ts";

interface Rec {
  readonly time: number;
  readonly block: number;
}

interface Placement {
  readonly key: string;
  readonly adopted: boolean;
}

const rec = (time: number, block: number): Rec => ({ time, block });

/** Outputs one placement per record, keyed by the projection and the block. */
function echo(name: string, retentionMs?: number): Projection<Rec, Placement> {
  return {
    name,
    retentionMs,
    process: (record) => [{ key: `${name} ${record.block}`, adopted: true }],
  };
}

const byTime = (r: Rec): number => r.time;

describe("projector", () => {
  test("projections run in the order added", () => {
    const projector = new Projector<Rec, Placement>(byTime);
    projector.add(echo("first"));
    projector.add(echo("second"));
    assert.deepEqual(
      projector.process(rec(0, 7)).map((p) => p.key),
      ["first 7", "second 7"],
    );
    assert.deepEqual(projector.names(), ["first", "second"]);
  });

  test("each projection warms up on its own window and outputs nothing", () => {
    const fed: Array<readonly [string, number]> = [];
    // Records the blocks it is fed.
    const recording = (name: string, retentionMs: number): Projection<Rec, Placement> => ({
      name,
      retentionMs,
      process(record) {
        fed.push([name, record.block]);
        return [{ key: "", adopted: true }];
      },
    });
    const projector = new Projector<Rec, Placement>(byTime);
    projector.add(recording("short", 10));
    projector.add(recording("long", 100));
    projector.add(echo("none"));
    assert.equal(projector.maxRetentionMs(), 100);
    // Log order, not time order: 95 arrived before 80.
    const log = [rec(0, 0), rec(95, 1), rec(80, 2), rec(100, 3)];
    assert.equal(projector.warmUpFrom(100), 0, "the longest window starts at 0");
    for (const record of log) projector.warm(record);
    assert.deepEqual(
      fed,
      [
        ["long", 0],
        ["short", 1],
        ["long", 1],
        ["long", 2],
        ["short", 3],
        ["long", 3],
      ],
      "short sees 90..; long sees all; none, without context, nothing",
    );
  });

  test("a projector with no context to keep is not warmed up", () => {
    const projector = new Projector<Rec, Placement>(byTime);
    projector.add(echo("none"));
    assert.equal(projector.maxRetentionMs(), undefined);
    assert.equal(projector.warmUpFrom(100), undefined);
    // A window never starts before 0.
    const kept = new Projector<Rec, Placement>(byTime);
    kept.add(echo("kept", 500));
    assert.equal(kept.warmUpFrom(100), 0);
  });

  test("a difference without a restart means the projection is not deterministic", () => {
    let instances = 0;
    // Outputs a number that differs between instances.
    const fresh = (): Projector<Rec, Placement> => {
      const n = instances++;
      const projector = new Projector<Rec, Placement>(byTime);
      projector.add({ name: "counter", process: () => [{ key: String(n), adopted: true }] });
      return projector;
    };
    const result = checkRestarts(fresh, [rec(0, 0)], []);
    assert.ok(!result.ok, "two instances differ");
    assert.deepEqual([result.error.restart, result.error.record], [undefined, 0]);
    assert.equal(
      differenceMessage(result.error, (p) => p.key),
      "without a restart, record 0 derived [1] instead of [0]",
    );
  });

  test("a difference after a restart names the restart's cursor", () => {
    // Counts the records it has seen: a restart forgets them.
    const fresh = (): Projector<Rec, Placement> => {
      let count = 0;
      const projector = new Projector<Rec, Placement>(byTime);
      projector.add({
        name: "count",
        process: () => [{ key: String(++count), adopted: true }],
      });
      return projector;
    };
    const result = checkRestarts(fresh, [rec(0, 0), rec(1, 1), rec(2, 2)], [2]);
    assert.ok(!result.ok);
    assert.deepEqual([result.error.restart, result.error.record], [2, 2]);
    assert.equal(
      differenceMessage(result.error),
      'after a restart at 2, record 2 derived [{ key: "1", adopted: true }] ' +
        'instead of [{ key: "3", adopted: true }]',
    );
  });
});

describe("the documented example", () => {
  const fresh = (): Projector<Seen, string> => {
    const projector = new Projector<Seen, string>((s) => s.at);
    projector.add(new Repeats());
    return projector;
  };
  const every = (log: readonly Seen[]): number[] => log.map((_, i) => i).slice(1);

  test("a restart after any record changes nothing", () => {
    const log = seen([
      [0, 1],
      [10_000, 2],
      [20_000, 1],
      [90_000, 1],
      [100_000, 2],
    ]);
    assert.deepEqual(fresh().process(log[0] as Seen), []);
    assert.deepEqual(checkRestarts(fresh, log, every(log)), { ok: true });
  });

  // A record arriving long after its time is ignored live, as a warm-up
  // ignores it: it must not stand in for the newer sighting of its id.
  test("a late record is ignored live as a warm-up ignores it", () => {
    const late = seen([
      [100_000, 1],
      [0, 1],
      [100_001, 1],
    ]);
    assert.deepEqual(checkRestarts(fresh, late, every(late)), { ok: true });
  });
});

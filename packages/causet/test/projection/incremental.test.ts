// Incremental equals from scratch (the Rust port's
// causet-projection/tests/incremental.rs): each id's newest value by event
// time, with records arriving late and out of order. Kept by event time, it
// passes; overwritten in arrival order, the check finds it and shrinks it to
// its story: two records of one id, the newer arriving first.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Debug, debugCustom } from "../../src/index.ts";
import {
  type CheckResult,
  checkIncremental,
  type Mismatch,
  mismatchMessage,
  type Projection,
} from "../../src/projection/index.ts";
import { check as checkRuns, type Rng, replay, search } from "../../src/test/index.ts";

interface Rec {
  readonly time: number;
  readonly id: number;
  readonly value: number;
}

/** An id's newest value, by event time. */
class Newest {
  readonly key: string;
  readonly time: number;
  readonly value: number;

  constructor(key: string, time: number, value: number) {
    this.key = key;
    this.time = time;
    this.value = value;
  }

  /** As Rust's derived `Debug` prints it. */
  [debugCustom](): string {
    return Debug.record("Newest", [
      ["key", Debug.string(this.key)],
      ["time", Debug.int(this.time)],
      ["value", Debug.int(this.value)],
    ]);
  }
}

const key = (id: number): string => `id ${id}`;

/**
 * Each id's newest record; `byEventTime` false overwrites with every record,
 * in arrival order: the mistake to find.
 */
class Latest implements Projection<Rec, Newest> {
  readonly name = "latest";
  readonly #byEventTime: boolean;
  readonly #newest = new Map<number, readonly [time: number, value: number]>();

  constructor(byEventTime: boolean) {
    this.#byEventTime = byEventTime;
  }

  process(record: Rec): Newest[] {
    const known = this.#newest.get(record.id);
    const older = known !== undefined && known[0] > record.time;
    if (this.#byEventTime && older) return [];
    this.#newest.set(record.id, [record.time, record.value]);
    return [new Newest(key(record.id), record.time, record.value)];
  }
}

/** Every record, kept: the definition, recomputed from scratch. */
class History implements Projection<Rec, never> {
  readonly name = "history";
  readonly #records: Rec[] = [];

  process(record: Rec): never[] {
    this.#records.push(record);
    return [];
  }

  /** The newest record of the key's id; of two at one time, the later to arrive. */
  newest(k: string): Newest | undefined {
    let found: Rec | undefined;
    for (const r of this.#records) {
      if (key(r.id) === k && (found === undefined || r.time >= found.time)) found = r;
    }
    return found === undefined ? undefined : new Newest(k, found.time, found.value);
  }
}

function check(byEventTime: boolean, log: readonly Rec[]): CheckResult<Mismatch<Newest>> {
  return checkIncremental({
    projection: new Latest(byEventTime),
    reference: new History(),
    records: log,
    key: (o) => o.key,
    recompute: (_, history, k) => history.newest(k),
  });
}

/**
 * Records of a few ids as time goes on, each arriving after a delay: the
 * log is in arrival order.
 */
function generate(rng: Rng): Rec[] {
  let time = 0;
  const arrivals: Array<{ arrival: number; step: number; record: Rec }> = [];
  while (rng.more()) {
    time += rng.below(10);
    const id = rng.below(3);
    const record: Rec = { time, id, value: rng.below(100) };
    const arrival = time + rng.below(30);
    arrivals.push({ arrival, step: arrivals.length, record });
  }
  arrivals.sort((a, b) => a.arrival - b.arrival || a.step - b.step);
  return arrivals.map((a) => a.record);
}

const quick = { runs: 300 };

const log: readonly Rec[] = [
  { time: 5, id: 1, value: 50 },
  { time: 2, id: 1, value: 20 },
];

describe("incremental", () => {
  test("a projection kept by event time equals its recomputation", () => {
    checkRuns(quick, (rng) => {
      const result = check(true, generate(rng));
      if (!result.ok) assert.fail(mismatchMessage(result.error));
    });
  });

  test("a projection overwritten in arrival order is found and shrunk", () => {
    const found = search(quick, (rng) => {
      const result = check(false, generate(rng));
      if (!result.ok) assert.fail(mismatchMessage(result.error));
    });
    assert.ok(found !== undefined, "arrival order loses the newest value");
    const shrunk = replay(found.choices, generate);
    assert.equal(shrunk.length, 2, JSON.stringify(shrunk));
    assert.ok(
      (shrunk[0] as Rec).time > (shrunk[1] as Rec).time,
      `the newer arrives first: ${JSON.stringify(shrunk)}`,
    );
  });

  test("a mismatch names the record, the key and both outputs", () => {
    const result = check(false, log);
    assert.ok(!result.ok);
    const mismatch = result.error;
    assert.equal(mismatch.record, 1);
    assert.equal(mismatch.key, "id 1");
    assert.equal(mismatch.stored.value, 20);
    assert.equal(mismatch.recomputed.value, 50);
    assert.equal(
      mismatchMessage(mismatch),
      'after record 1, id 1 is stored as Newest { key: "id 1", time: 2, value: 20 }, ' +
        'but every record so far gives Newest { key: "id 1", time: 5, value: 50 }',
    );
  });

  test("a projection kept by event time passes on the same log", () => {
    assert.deepEqual(check(true, log), { ok: true });
  });

  test("a key no longer maintained is skipped", () => {
    const skipAll = checkIncremental({
      projection: new Latest(false),
      reference: new History(),
      records: log,
      key: (o) => o.key,
      recompute: () => undefined,
    });
    assert.deepEqual(skipAll, { ok: true });
  });

  test("stored keys are compared in key order", () => {
    // Outputs `b`, then `a`, each recomputed differently: the first mismatch
    // is the smaller key, whichever was stored first.
    const twoKeys: Projection<Rec, Newest> = {
      name: "two keys",
      process: (r) => [new Newest("b", r.time, 1), new Newest("a", r.time, 1)],
    };
    const result = checkIncremental({
      projection: twoKeys,
      reference: new History(),
      records: [{ time: 0, id: 0, value: 0 }],
      key: (o) => o.key,
      recompute: (_, __, k) => new Newest(k, 0, 2),
    });
    assert.ok(!result.ok);
    assert.equal(result.error.key, "a");
  });
});

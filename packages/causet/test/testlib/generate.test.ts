// Generated runs and shrinking (the Rust port's causet-test tests/generate.rs,
// as the OCaml port has it): the stream of choices, failure keys, the
// limits, and what `check` reports. Then the cross-port checks: the
// generator's draws against vectors printed by the Rust implementation, and
// the planted failures found at the seeds, and shrunk to the lists in the
// runs, the Rust port reports.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { bugCondition, component, ManualClock, message, rootPath } from "../../src/index.ts";
import {
  type Config,
  check,
  Node,
  type Rng,
  Rng as RngClass,
  replay,
  Swarm,
  search,
} from "../../src/test/index.ts";
import { fails, firstSeed, found, foundString } from "./support.ts";

// ---------------------------------------------------------------------------
// A number that two invariants watch, and that can fault or report a bug.

type SetNumber = { readonly kind: "number.set"; readonly n: number };

const setNumber = message<SetNumber>("number.action", { debug: (v) => `Set(${v.n})` });

const numberComponent = component<number>()({
  name: "number",
  actions: setNumber,
  reduce(ctx, { n }) {
    if (n === 14) throw new Error("fourteen");
    if (n === 8) bugCondition("eight is unlucky", { n });
    ctx.set(n);
  },
});

function number(): Node<number, undefined> {
  return Node.create("number", numberComponent, {
    state: 0,
    services: undefined,
    session: 1,
    clock: new ManualClock(1_000),
  })
    .check("high", (n) => (n >= 50 ? `${n} is high` : undefined))
    .check("odd", (n) => (n % 2 === 1 ? `${n} is odd` : undefined));
}

function set(node: Node<number, undefined>, n: number): void {
  node.dispatch(node.mount(rootPath(numberComponent)), { kind: "number.set", n });
}

const quick: Partial<Config> = { runs: 200 };

// A handler that catches the throw of its dispatch, then throws an error with
// the same message elsewhere: the fault is the first.

type Catch = { readonly kind: "catcher.start" } | { readonly kind: "catcher.boom" };
type Run = { readonly kind: "catcher.run" };

// The line of the throw below, as a stack names it.
const boomLine = Number(new Error().stack?.split("\n")[1]?.match(/:(\d+):\d+\)?$/)?.[1]) + 2;
function boom(): never {
  throw new Error("boom");
}

const catcher = component<undefined>()({
  name: "catcher",
  actions: message<Catch>("catcher.action"),
  effects: message<Run>("catcher.effect"),
  reduce(ctx, action) {
    if (action.kind === "catcher.start") ctx.emitEffect({ kind: "catcher.run" });
    else boom();
  },
  handle(ctx) {
    try {
      ctx.dispatch({ kind: "catcher.boom" });
    } catch {
      // Caught: the Store faulted all the same.
    }
    throw new Error("boom");
  },
});

// ---------------------------------------------------------------------------

describe("the stream of choices", () => {
  test("a replayed list is clamped to each bound, then zero", () => {
    const drawn = replay([7, 99, 3], (rng) => [
      rng.below(10),
      rng.below(5),
      rng.below(1),
      rng.below(4),
      rng.below(4),
    ]);
    // 99 clamps to 4; a draw from one value is no choice; past the end, 0.
    assert.deepEqual(drawn, [7, 4, 0, 3, 0]);
  });

  test("a choice of zero is the simplest answer", () => {
    replay([], (rng) => {
      assert.equal(rng.more(), false);
      assert.equal(rng.chance(99, 100), false);
      assert.equal(rng.pick(["first", "second"]), "first");
      assert.equal(rng.between(5, 9), 5);
    });
  });

  test("a split takes one choice and records nothing", () => {
    replay([5, 2], (rng) => {
      const world = rng.split();
      const drawn = [0, 1, 2].map(() => world.below(1_000));
      assert.equal(rng.below(10), 2, "the world's draws are not the run's");
      assert.deepEqual(rng.choices(), [5, 2]);
      assert.equal(world.choices(), undefined);
      // The world is the seed's: replaying the choice replays it.
      const same = new RngClass(5);
      assert.deepEqual(
        [0, 1, 2].map(() => same.below(1_000)),
        drawn,
      );
    });
  });

  test("the world does not shift the steps", () => {
    const steps = (worldDraws: number): number[] => {
      const rng = new RngClass(9);
      const world = rng.split();
      const out: number[] = [];
      for (let i = 0; i < 5; i++) {
        out.push(rng.below(100));
        for (let j = 0; j < worldDraws; j++) world.below(100);
      }
      return out;
    };
    assert.deepEqual(steps(0), steps(7));
  });

  // Rust's clones share one stream; a TypeScript Rng is shared by reference.
  test("copies draw from one stream", () => {
    const a = new RngClass(3);
    const b = a;
    const first = [a.next(), b.next()];
    const fresh = new RngClass(3);
    assert.deepEqual(first, [fresh.next(), fresh.next()]);
  });
});

describe("swarms", () => {
  type Kind = "send" | "deliver" | "restart";
  const kinds: ReadonlyArray<readonly [Kind, number]> = [
    ["send", 2],
    ["deliver", 1],
    ["restart", 1],
  ];

  test("a swarm of zero choices has every kind and picks the first", () => {
    replay([], (rng) => {
      const swarm = new Swarm(rng, kinds);
      assert.deepEqual(swarm.kinds(), ["send", "deliver", "restart"]);
      assert.equal(swarm.pick(rng), "send");
    });
  });

  test("a swarm picks only the kinds it drew", () => {
    replay([1, 0, 1, 7, 3], (rng) => {
      const swarm = new Swarm(rng, kinds);
      assert.deepEqual(swarm.kinds(), ["deliver"]);
      assert.equal(swarm.pick(rng), "deliver");
      assert.equal(swarm.pick(rng), "deliver");
    });
  });

  test("a swarm with every kind off has them all", () => {
    replay([1, 1, 1], (rng) => {
      assert.equal(new Swarm(rng, kinds).kinds().length, 3);
    });
  });

  test("a swarm picks by weight", () => {
    replay([], (rng) => {
      const swarm = new Swarm(rng, kinds);
      const seeded = new RngClass(4);
      let sends = 0;
      for (let i = 0; i < 4_000; i++) if (swarm.pick(seeded) === "send") sends++;
      assert.ok(sends >= 1_800 && sends < 2_200, `${sends} of 4,000`);
    });
  });

  // Regression: weights whose total overflows are refused when the swarm is
  // made, not wrapped or thrown on when it picks. Rust's bound is u64::MAX,
  // OCaml's max_int; a choice here is exact up to Number.MAX_SAFE_INTEGER.
  test("a swarm refuses weights that overflow", () => {
    const message = fails(() =>
      replay([], (rng) => new Swarm(rng, [[0, 2 ** 52] as const, [1, 2 ** 52] as const])),
    );
    assert.ok(message.includes("a swarm's weights must total at most"), message);
  });

  // Regression: the largest total that fits reaches its last kind.
  test("a swarm of the largest total picks its last kind", () => {
    replay([0, 0, Number.MAX_SAFE_INTEGER - 1], (rng) => {
      const swarm = new Swarm(rng, [
        [0, Number.MAX_SAFE_INTEGER - 1],
        [1, 1],
      ]);
      assert.equal(swarm.pick(rng), 1);
    });
  });
});

describe("shrinking keeps to one failure", () => {
  test("shrinking does not trade one invariant for another", () => {
    // One draw, as the property draws it, picks the first failure: a seed
    // whose first run sets a high number. Shrinking lowers it, and 49 would
    // still fail, but as "odd": the key keeps it at the smallest high one.
    const seed = firstSeed((s) => new RngClass(s).below(100) >= 50);
    const f = found(search({ ...quick, seed }, (rng) => set(number(), rng.below(100))));
    assert.deepEqual([f.seed, f.key], [seed, 'node number: invariant "high"']);
    assert.deepEqual(f.choices, [50]);
  });

  test("a fault is keyed by where the code threw", () => {
    const f = found(search(quick, (rng) => set(number(), 2 * rng.below(10) + 14 * rng.below(2))));
    assert.ok(
      f.key.startsWith("node number: fault at ") && f.key.includes("generate.test.ts:"),
      f.key,
    );
    // The run sets 14 either as 2 * 7 + 0 or as 2 * 0 + 14. From [7, 0] no
    // single edit reaches the smaller [0, 1]; the two-choice pass does.
    assert.deepEqual(f.choices, [0, 1], foundString(f));
  });

  test("a fault a handler caught is keyed by the first throw", () => {
    const f = found(
      search(quick, () => {
        const node = Node.create("catcher", catcher, {
          state: undefined,
          services: undefined,
          session: 1,
          clock: new ManualClock(1),
        });
        node.dispatch(node.mount(rootPath(catcher)), { kind: "catcher.start" });
      }),
    );
    assert.ok(
      f.key.startsWith("node catcher: fault at ") && f.key.endsWith(`generate.test.ts:${boomLine}`),
      `${f.key}, not line ${boomLine}`,
    );
  });

  test("an unexpected bug report fails the node", () => {
    const f = found(search(quick, (rng) => set(number(), [2, 4, 8][rng.below(3)] as number)));
    assert.ok(
      f.key.startsWith("node number: bug report at ") && f.key.includes("generate.test.ts:"),
      f.key,
    );
    assert.deepEqual(f.choices, [2]);

    // Expected, it fails nothing, and the test reads it.
    const node = number().allowBugs();
    set(node, 8);
    assert.equal(node.bugReports.length, 1);
  });

  test("a property that holds finds nothing", () => {
    assert.equal(
      search(quick, (rng) => set(number(), 10 * rng.below(5))),
      undefined,
    );
  });
});

describe("limits", () => {
  test("a generator that rejects everything fails the test", () => {
    const message = fails(() => check({ runs: 10 }, (rng) => rng.reject()));
    assert.ok(message.includes("the generator rejects almost everything"), message);
  });

  test("rejected runs are neither runs nor failures", () => {
    // Half the runs reject; the rest pass.
    assert.equal(
      search(quick, (rng) => {
        if (rng.chance(1, 2)) rng.reject();
      }),
      undefined,
    );
  });

  test("a run that does not end fails at its step budget", () => {
    const f = found(
      search({ ...quick, maxSteps: 50 }, () => {
        const node = number();
        for (;;) set(node, 2);
      }),
    );
    assert.equal(f.key, "step budget");
  });

  test("a property that returns a promise is refused, not run", () => {
    const message = fails(() => search({ runs: 1 }, (async () => {}) as (rng: Rng) => void));
    assert.ok(message.includes("returned a promise"), message);
  });
});

describe("check", () => {
  test("check fails with the shrunk run's own failure", () => {
    const seed = firstSeed((s) => new RngClass(s).below(100) >= 50);
    const message = fails(() => check({ ...quick, seed }, (rng) => set(number(), rng.below(100))));
    assert.ok(message.includes('invariant "high": 50 is high'), message);
  });

  test("check says so when a failure does not repeat", () => {
    let failed = false;
    const message = fails(() =>
      check(quick, () => {
        const before = failed;
        failed = true;
        if (!before) throw new Error("fails once only");
      }),
    );
    assert.ok(message.includes("passed when replayed: the run is not repeatable"), message);
  });

  test("CAUSET_SEED and CAUSET_RUNS override the seed and the runs", () => {
    const seen: number[] = [];
    const saved = [process.env.CAUSET_SEED, process.env.CAUSET_RUNS];
    process.env.CAUSET_SEED = "40";
    process.env.CAUSET_RUNS = "3";
    try {
      check({ runs: 50, determinism: false }, (rng) => {
        seen.push(rng.seed ?? -1);
      });
      process.env.CAUSET_RUNS = "three";
      const message = fails(() => check(() => {}));
      assert.equal(message, 'CAUSET_RUNS="three" is not a number');
    } finally {
      for (const [name, value] of [
        ["CAUSET_SEED", saved[0]],
        ["CAUSET_RUNS", saved[1]],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    // A recording generator's seed is the run's.
    assert.deepEqual(seen, [40, 41, 42]);
  });
});

describe("determinism", () => {
  // Bumped by every making of a run: a run that reads it reads what its
  // choices do not decide.
  let made = 0;

  // Sets the number once, or twice on every other making.
  const readsACounter = (rng: Rng): void => {
    const m = made++;
    const node = number();
    const n = rng.below(10) * 2;
    set(node, n);
    if (m % 2 === 1) set(node, n);
  };

  test("a run made differently from its own choices is not deterministic", () => {
    made = 0;
    const f = found(search({ runs: 5 }, readsACounter));
    assert.deepEqual([f.key, f.seed], ["not deterministic", 0]);
    assert.equal(f.detail, "the first made 1 executions, refusals and inline calls, the second 2");
  });

  test("the same kinds with other values are not deterministic", () => {
    made = 0;
    // Sets the number from the counter, not from the choices: the same kind
    // every time, with another value on every making.
    const f = found(search({ runs: 5 }, () => set(number(), (made++ % 2) * 2)));
    assert.equal(f.key, "not deterministic");
    const detail = f.detail ?? "";
    assert.ok(detail.startsWith("at step 1: first ") && detail.endsWith(": Set(2)"), detail);
  });

  test("a run that passes, then is rejected, is not deterministic", () => {
    made = 0;
    // Passes on its first making and rejects on the next.
    const f = found(
      search({ runs: 5 }, (rng) => {
        const m = made++;
        set(number(), 2);
        if (m % 2 === 1) rng.reject();
      }),
    );
    assert.equal(f.key, "not deterministic");
    assert.equal(f.detail, "the first passed and the second was rejected");
  });

  test("check fails a run that is not deterministic", () => {
    made = 0;
    const message = fails(() => check({ runs: 5 }, readsACounter));
    assert.ok(message.includes("is not deterministic: made twice from the same"), message);
  });

  test("the determinism check can be turned off", () => {
    made = 0;
    assert.equal(search({ runs: 5, determinism: false }, readsACounter), undefined);
  });
});

describe("across the ports", () => {
  // Bounds that reach every way a draw is made: below 2^21, below 2^37, and
  // the wide ones up to 2^53.
  const bounds = [
    2,
    3,
    10,
    16,
    100,
    1000,
    2 ** 16,
    2 ** 20 + 7,
    2 ** 21 - 1,
    2 ** 21,
    2 ** 31 + 1,
    2 ** 32,
    2 ** 32 + 1,
    2 ** 37 - 1,
    2 ** 37,
    2 ** 37 + 3,
    2 ** 40 + 9,
    2 ** 52,
    2 ** 53 - 1,
    2 ** 53,
  ];

  test("a seed draws the Rust port's choices", () => {
    // Each line: a seed, then three rounds of a draw below each bound, as
    // printed by `Rng::new(seed)` and `below` in the Rust port.
    const lines = readFileSync(new URL("rng_vectors.txt", import.meta.url), "utf8")
      .split("\n")
      .filter((line) => line !== "");
    assert.equal(lines.length, 10);
    for (const line of lines) {
      const [seed, ...expected] = line.split(" ").map(Number);
      const rng = new RngClass(seed as number);
      const drawn: number[] = [];
      for (let round = 0; round < 3; round++) for (const b of bounds) drawn.push(rng.below(b));
      assert.deepEqual(drawn, expected, `seed ${seed}`);
    }
  });

  test("a seed draws the same stream in every port, a split one's included", () => {
    // These numbers are the Rust and OCaml ports' too. Each row: a seed, its
    // first three `next`, the seed its `split` draws, that child's two
    // `next`, `below(10)` and `below(1000)`, and the parent's next `next`
    // after the split.
    const rows: ReadonlyArray<readonly [number, number[], number, number[], number]> = [
      [
        0,
        [184964832154816, 6929580258060647, 1228259715532165],
        3299258355452336,
        [1556177596879896, 3079948183007717, 8, 526],
        7187964147299700,
      ],
      [
        1,
        [2865243701272905, 3251949076935262, 5527171857800482],
        429432007478425,
        [4151588442903439, 1578455540222732, 3, 225],
        7693114567407942,
      ],
      [
        42,
        [6529064058451075, 4471935826588234, 5180173260398988],
        8129784920598100,
        [6074493261542752, 4401473988561057, 8, 573],
        7978443526906943,
      ],
      [
        3735928559,
        [8929200111742449, 6872159228071956, 8932636711779373],
        1915845255195443,
        [8611885385275428, 5148353159110923, 9, 640],
        7467217096916731,
      ],
      [
        9007199254740991,
        [7124478592440004, 1111579265331998, 1373957957192600],
        4568600538254545,
        [4916215589202146, 5472395411161787, 4, 847],
        7729296003959000,
      ],
    ];
    for (const [seed, nexts, splitSeed, child, after] of rows) {
      const rng = new RngClass(seed);
      assert.deepEqual([rng.next(), rng.next(), rng.next()], nexts, `seed ${seed}`);
      const world = rng.split();
      assert.equal(world.seed, splitSeed, `seed ${seed}`);
      const drawn = [world.next(), world.next(), world.below(10), world.below(1000)];
      assert.deepEqual(drawn, child, `seed ${seed}`);
      assert.equal(rng.next(), after, `seed ${seed}`);
    }
  });

  // Each found failure as the Rust port finds it: the seed, the original
  // run's length, the shrunk choices and the runs shrinking made.
  const shape = (f: {
    seed: number;
    choices: readonly number[];
    original: number;
    shrinks: number;
  }) => ({
    seed: f.seed,
    choices: [...f.choices],
    original: f.original,
    shrinks: f.shrinks,
  });

  test("planted failures are found and shrunk as in the Rust port", () => {
    const seed = firstSeed((s) => new RngClass(s).below(100) >= 50);
    assert.equal(seed, 1);
    const high = found(search({ ...quick, seed }, (rng) => set(number(), rng.below(100))));
    assert.deepEqual(shape(high), { seed: 1, choices: [50], original: 1, shrinks: 15 });
    const fault = found(
      search(quick, (rng) => set(number(), 2 * rng.below(10) + 14 * rng.below(2))),
    );
    assert.deepEqual(shape(fault), { seed: 7, choices: [0, 1], original: 2, shrinks: 15 });
    const bug = found(search(quick, (rng) => set(number(), [2, 4, 8][rng.below(3)] as number)));
    assert.deepEqual(shape(bug), { seed: 1, choices: [2], original: 1, shrinks: 3 });
    const budget = found(
      search({ ...quick, maxSteps: 50 }, () => {
        const node = number();
        for (;;) set(node, 2);
      }),
    );
    assert.deepEqual(shape(budget), { seed: 0, choices: [], original: 0, shrinks: 0 });
  });
});

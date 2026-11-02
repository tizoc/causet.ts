// Generation edges (the Rust port's causet-test tests/generate_edges.rs, as
// the OCaml port has it): the final replay starts a fresh run, a saved case
// keeps its step limit, and a fault keeps the faulting code's place when
// something the Store notifies throws too, before the fault or after it, or
// the application caught an error of its own, first or in a cleanup while
// the fault unwinds. The Store keeps the faulting error's own place, so
// none of them can move it; these tests hold it to that.

import assert from "node:assert/strict";
import { test } from "node:test";
import { bugCondition, component, ManualClock, message, rootPath } from "../../src/index.ts";
import type { Observer } from "../../src/observers/index.ts";
import {
  type Config,
  check,
  Node,
  type Rng,
  Rng as RngClass,
  replay,
  replayFound,
  search,
} from "../../src/test/index.ts";
import { fails, firstSeed, found, foundString } from "./support.ts";

type Input =
  | { readonly kind: "generation.edge.set"; readonly n: number }
  | { readonly kind: "generation.edge.crash_a" }
  | { readonly kind: "generation.edge.crash_b" }
  | { readonly kind: "generation.edge.report_then_crash"; readonly b: boolean }
  | { readonly kind: "generation.edge.caught_then_crash"; readonly b: boolean }
  | { readonly kind: "generation.edge.cleanup_then_crash"; readonly b: boolean };

const inputs = message<Input>("generation.edge");

const crash = (b: boolean): Input => ({
  kind: b ? "generation.edge.crash_b" : "generation.edge.crash_a",
});

// A cleanup that throws and catches an error of its own.
function cleanUp(): void {
  try {
    throw new Error("handled cleanup panic");
  } catch {
    // Handled.
  }
}

const counter = component<number>()({
  name: "counter",
  actions: inputs,
  reduce(ctx, input) {
    switch (input.kind) {
      case "generation.edge.set":
        ctx.set(input.n);
        break;
      case "generation.edge.crash_a":
        throw new Error("fault A");
      case "generation.edge.crash_b":
        throw new Error("fault B");
      case "generation.edge.report_then_crash":
        bugCondition("expected diagnostic before a queued child");
        ctx.emitAction(crash(input.b));
        break;
      case "generation.edge.cleanup_then_crash":
        // A cleanup that catches its own error while the fault unwinds
        // through it: Rust's destructor, here a `finally`.
        try {
          if (input.b) throw new Error("fault B");
          throw new Error("fault A");
        } finally {
          cleanUp();
        }
      case "generation.edge.caught_then_crash":
        // An error the application catches itself, then a fault.
        try {
          throw new Error("handled inside the reducer");
        } catch {
          // Handled.
        }
        ctx.emitAction(crash(input.b));
        break;
    }
  },
});

function node(): Node<number, undefined> {
  return Node.create("counter", counter, {
    state: 0,
    services: undefined,
    session: 1,
    clock: new ManualClock(0),
  }).check("not one", (state) => (state === 1 ? "one is invalid" : undefined));
}

function dispatch(n: Node<number, undefined>, input: Input): void {
  n.dispatch(n.mount(rootPath(counter)), input);
}

const oneStep: Partial<Config> = { runs: 1, maxSteps: 1, maxShrinks: 0 };

test("the final replay of check starts with a fresh step counter", () => {
  const failed = fails(() =>
    check(oneStep, () => dispatch(node(), { kind: "generation.edge.set", n: 1 })),
  );
  assert.ok(failed.includes('invariant "not one"'), `wrong final failure: ${failed}`);
});

test("a saved budget failure repeats through the public replay", () => {
  const property = (): void => {
    const n = node();
    dispatch(n, { kind: "generation.edge.set", n: 2 });
    dispatch(n, { kind: "generation.edge.set", n: 2 });
  };
  const f = found(search(oneStep, property));
  assert.equal(f.key, "step budget");
  assert.throws(
    () => replayFound(f, property),
    Error,
    `the advertised saved failure passed on replay: ${foundString(f)}`,
  );
});

const seedOfB = (): number => firstSeed((s) => new RngClass(s).below(2) === 1);

test("an ignored fault observer's throw does not merge distinct Store faults", () => {
  const config: Partial<Config> = { runs: 1, seed: seedOfB(), maxSteps: 10, maxShrinks: 50 };
  const faultObserverThrows: Observer = {
    fault() {
      throw new Error("ignored observer failure");
    },
  };
  const property = (rng: Rng, observer: boolean): void => {
    const n = node();
    if (observer) n.store.addObserver(faultObserverThrows);
    dispatch(n, crash(rng.below(2) !== 0));
  };
  const without = found(search(config, (rng) => property(rng, false)));
  assert.deepEqual(
    without.choices,
    [1],
    `the original B fault must stay B: ${foundString(without)}`,
  );
  const withObserver = found(search(config, (rng) => property(rng, true)));
  assert.deepEqual(
    withObserver.choices,
    without.choices,
    `an ignored observer changed fault identity: ${foundString(withObserver)}`,
  );
});

test("a bare replay still has a step limit", () => {
  const endless = fails(() =>
    replay([], () => {
      const n = node();
      for (;;) dispatch(n, { kind: "generation.edge.set", n: 2 });
    }),
  );
  // Rust's message names the knob, Config::max_steps; this port's is the
  // config's `maxSteps`.
  assert.ok(endless.includes("maxSteps"), endless);
});

// Searches `input` on a seed whose first choice is 1 (fault B), with and
// without `noise`, and checks both keep fault B.
function keepsFaultB(
  noise: (n: Node<number, undefined>) => void,
  input: (b: boolean) => Input,
): void {
  const config: Partial<Config> = { runs: 1, seed: seedOfB(), maxSteps: 10, maxShrinks: 50 };
  const property = (rng: Rng, noisy: boolean): void => {
    const n = node().allowBugs();
    if (noisy) noise(n);
    dispatch(n, input(rng.below(2) !== 0));
  };
  const quiet = found(search(config, (rng) => property(rng, false)));
  assert.deepEqual(quiet.choices, [1], `the original B fault must stay B: ${foundString(quiet)}`);
  const noisy = found(search(config, (rng) => property(rng, true)));
  assert.equal(noisy.key, quiet.key);
  assert.deepEqual(
    noisy.choices,
    quiet.choices,
    `an unrelated throw replaced the real fault key: ${foundString(noisy)}`,
  );
}

test("an ignored throw before the fault does not merge distinct Store faults", () => {
  const bugObserverThrows: Observer = {
    bug() {
      throw new Error("ignored report observer failure");
    },
  };
  keepsFaultB(
    (n) => n.store.addObserver(bugObserverThrows),
    (b) => ({ kind: "generation.edge.report_then_crash", b }),
  );
});

test("an error the application caught does not merge distinct Store faults", () => {
  keepsFaultB(
    () => {},
    (b) => ({ kind: "generation.edge.caught_then_crash", b }),
  );
});

test("an error a cleanup caught while the fault unwound does not merge faults", () => {
  keepsFaultB(
    () => {},
    (b) => ({ kind: "generation.edge.cleanup_then_crash", b }),
  );
});

// Generated runs and shrinking: runs made from a stream of choices, and a
// failing run's choices cut down to a small list that fails the same way.

import { checkSynchronous } from "../errors.ts";
import { type Rng, recording, replaying } from "./rng.ts";
import { Failed, panicKey, Rejected, run } from "./run.ts";

/** How `check` runs. `CAUSET_SEED` and `CAUSET_RUNS` override `seed` and `runs`. */
export interface Config {
  /** Runs that must pass. Run `i` draws from seed `seed + i`. */
  readonly runs: number;
  /** The first run's seed. */
  readonly seed: number;
  /** Rejected runs allowed before the test fails; `undefined` is ten times `runs`. */
  readonly maxRejects: number | undefined;
  /** Root inputs a run may take, counted over every `Node`. */
  readonly maxSteps: number;
  /** Runs shrinking may make. */
  readonly maxShrinks: number;
  /**
   * Makes every passing run a second time from its own choices, and fails
   * the first whose second making rejects, or differs in its executions,
   * refusals or inline calls on any node, or in their messages' printed
   * forms: something in it reads what its choices do not decide. A
   * difference only in State goes unseen; an invariant catches that.
   * Doubles the time passing runs that use a `Node` take.
   */
  readonly determinism: boolean;
}

/** 100 runs from seed 0, at most 10,000 root inputs each, 2,000 runs of shrinking. */
export const defaultConfig: Config = Object.freeze({
  runs: 100,
  seed: 0,
  maxRejects: undefined,
  maxSteps: 10_000,
  maxShrinks: 2_000,
  determinism: true,
});

/** A failing run, found and shrunk. */
export interface Found {
  /** The seed of the run that failed first. */
  readonly seed: number;
  /** What failed, the same for the original and the shrunk run. */
  readonly key: string;
  /** The shrunk run's choices: `replay(choices, f)` repeats it. */
  readonly choices: readonly number[];
  /** How many choices the original run made. */
  readonly original: number;
  /** How many runs shrinking made. */
  readonly shrinks: number;
  /** The step limit it was found under, which `replayFound` applies too. */
  readonly maxSteps: number;
  /**
   * For a run that was not deterministic (`key` "not deterministic"), where
   * its two makings first differ.
   */
  readonly detail: string | undefined;
}

/** A property: one run, drawing its choices from `rng`, throwing when it fails. */
export type Property = (rng: Rng) => void;

function withDefaults(config: Partial<Config>): Config {
  return { ...defaultConfig, ...config };
}

// Sets the step limit for the length of `f`.
function withLimit<T>(max: number, f: () => T): T {
  const previous = run.maxSteps;
  run.maxSteps = max;
  try {
    return f();
  } finally {
    run.maxSteps = previous;
  }
}

type Outcome =
  | { readonly kind: "passed" }
  | { readonly kind: "rejected" }
  | { readonly kind: "failed"; readonly key: string; readonly choices: number[] };

const passed: Outcome = Object.freeze({ kind: "passed" });
const rejected: Outcome = Object.freeze({ kind: "rejected" });

function attempt(f: Property, rng: Rng): Outcome {
  run.steps = 0;
  let result: unknown;
  try {
    result = f(rng);
  } catch (e) {
    if (e instanceof Rejected) return rejected;
    const key = e instanceof Failed ? e.key : panicKey(e);
    return { kind: "failed", key, choices: rng.choices() as number[] };
  }
  // A property that returns a promise would run on after the check moved
  // on: the mistake is the test's, not a failure of the run.
  checkSynchronous(result, "a property");
  return passed;
}

// `attempt`, keeping the run's executions when `traced`.
function attemptTraced(
  f: Property,
  rng: Rng,
  traced: boolean,
): { outcome: Outcome; trace: string[] } {
  if (traced) run.trace = [];
  try {
    const outcome = attempt(f, rng);
    return { outcome, trace: run.trace ?? [] };
  } finally {
    run.trace = undefined;
  }
}

// Where a run's second making first differs from its first, which passed.
function difference(
  first: readonly string[],
  second: readonly string[],
  outcome: Outcome,
): string | undefined {
  switch (outcome.kind) {
    case "failed":
      return `the first passed and the second failed (${outcome.key})`;
    // The same choices led one run to pass and the other to reject:
    // whatever the traces show, the two runs did not agree.
    case "rejected":
      return "the first passed and the second was rejected";
    case "passed":
      break;
  }
  const common = Math.min(first.length, second.length);
  for (let i = 0; i < common; i++) {
    if (first[i] !== second[i]) return `at step ${i + 1}: first ${first[i]}, then ${second[i]}`;
  }
  if (first.length !== second.length) {
    return `the first made ${first.length} executions, refusals and inline calls, the second ${second.length}`;
  }
  return undefined;
}

// Shorter, or as long and smaller at the first difference.
function smaller(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return a.length < b.length;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return (a[i] as number) < (b[i] as number);
  }
  return false;
}

function same(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((c, i) => c === b[i]);
}

// How far after a lowered choice the two-choice pass looks for one to set,
// and the values it tries there.
const pairWindow = 4;
const pairValues = 4;

/**
 * Passes over the choices until none makes progress or the budget is
 * spent. An edit is kept only if the run fails with the same key and makes
 * a smaller list of choices. The passes and their order are the other
 * ports', so that a failure shrinks to the same list on all three.
 */
function shrink(
  f: Property,
  key: string,
  start: readonly number[],
  budget: number,
): { choices: number[]; runs: number } {
  let best = [...start];
  let runs = 0;
  const tryEdit = (candidate: number[]): boolean => {
    if (runs >= budget) return false;
    runs++;
    const outcome = attempt(f, replaying(candidate));
    if (outcome.kind === "failed" && outcome.key === key && smaller(outcome.choices, best)) {
      best = outcome.choices;
      return true;
    }
    return false;
  };
  shrinking: for (;;) {
    const before = best;
    // 1. Delete a span: removes steps. Every length up to 8, since a step
    // is as many choices as it draws.
    for (let len = 8; len >= 1; len--) {
      let i = 0;
      while (i + len <= best.length) {
        const candidate = [...best.slice(0, i), ...best.slice(i + len)];
        if (!tryEdit(candidate)) i++;
      }
    }
    // 2. Set a span to 0.
    for (const len of [8, 4, 2, 1]) {
      for (let i = 0; i + len <= best.length; i++) {
        if (best.slice(i, i + len).some((c) => c !== 0)) {
          const candidate = [...best];
          candidate.fill(0, i, i + len);
          tryEdit(candidate);
        }
      }
    }
    // 3. Lower one choice: the smallest value that still fails, by halving
    // the distance toward 0.
    for (let i = 0; i < best.length; i++) {
      let low = 0;
      let high = best[i] as number;
      while (low < high && i < best.length) {
        const mid = low + Math.floor((high - low) / 2);
        const candidate = [...best];
        candidate[i] = mid;
        if (tryEdit(candidate)) high = mid;
        else low = mid + 1;
      }
    }
    // 4. Two choices at once, only when no single edit helps: lower a choice
    // (to 0, else to half) and set one of the next few to a small value. A
    // list smaller at its first difference can need both, as when one draw
    // stood in for what a later one now provides.
    if (same(best, before)) {
      for (let i = 0; i < best.length; i++) {
        const current = best[i] as number;
        for (const lowered of [0, Math.floor(current / 2)]) {
          if (lowered >= current) continue;
          const end = Math.min(best.length, i + 1 + pairWindow);
          for (let j = i + 1; j < end; j++) {
            for (let value = 0; value <= pairValues; value++) {
              if (value === best[j]) continue;
              const candidate = [...best];
              candidate[i] = lowered;
              candidate[j] = value;
              if (tryEdit(candidate)) continue shrinking;
            }
          }
        }
      }
    }
    if (same(best, before) || runs >= budget) return { choices: best, runs };
  }
}

/**
 * What `check` does before reporting: the first failing run, shrunk, or
 * `undefined` when `config.runs` runs passed. It reads no environment and
 * replays nothing: it is how a test shows that a planted bug is found.
 * Throws when `f` rejects more runs than allowed.
 */
export function search(config: Partial<Config>, f: Property): Found | undefined {
  const c = withDefaults(config);
  return withLimit(c.maxSteps, () => {
    const maxRejects = c.maxRejects ?? c.runs * 10;
    let passedRuns = 0;
    let rejectedRuns = 0;
    let seed = c.seed;
    while (passedRuns < c.runs) {
      const rng = recording(seed);
      const { outcome, trace: first } = attemptTraced(f, rng, c.determinism);
      switch (outcome.kind) {
        case "passed": {
          // A run that made no Store, such as a projection's, has nothing
          // to compare.
          if (c.determinism && first.length !== 0) {
            const choices = rng.choices() as number[];
            const again = attemptTraced(f, replaying(choices), true);
            const detail = difference(first, again.trace, again.outcome);
            if (detail !== undefined) {
              return {
                seed,
                key: "not deterministic",
                original: choices.length,
                choices,
                shrinks: 0,
                maxSteps: c.maxSteps,
                detail,
              };
            }
          }
          passedRuns++;
          break;
        }
        case "rejected":
          rejectedRuns++;
          if (rejectedRuns > maxRejects) {
            throw new Error(
              `${rejectedRuns} runs rejected and ${passedRuns} passed: the generator rejects almost everything, so it tests almost nothing`,
            );
          }
          break;
        case "failed": {
          const shrunk = shrink(f, outcome.key, outcome.choices, c.maxShrinks);
          return {
            seed,
            key: outcome.key,
            choices: shrunk.choices,
            original: outcome.choices.length,
            shrinks: shrunk.runs,
            maxSteps: c.maxSteps,
            detail: undefined,
          };
        }
      }
      seed++;
    }
    return undefined;
  });
}

/**
 * Runs `f` on exactly `choices` (each clamped to its draw's bound, then 0
 * past the end), under `config`'s step limit, the default one unless given:
 * a failure `check` found, kept as a regression test. Returns what `f`
 * returns.
 */
export function replay<T>(
  choices: readonly number[],
  f: (rng: Rng) => T,
  config: Partial<Config> = {},
): T {
  return withLimit(withDefaults(config).maxSteps, () => {
    run.steps = 0;
    return f(replaying(choices));
  });
}

/** `replay` of a found failure, under the step limit it was found with. */
export function replayFound<T>(found: Found, f: (rng: Rng) => T): T {
  return replay(found.choices, f, { maxSteps: found.maxSteps });
}

function readEnv(name: string): number | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  const value = env?.[name];
  if (value === undefined) return undefined;
  const n = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n)) throw new Error(`${name}=${JSON.stringify(value)} is not a number`);
  return n;
}

/** `config` with `runs` from `CAUSET_RUNS` and `seed` from `CAUSET_SEED`, when they are set. */
export function fromEnv(config: Partial<Config>): Config {
  const c = withDefaults(config);
  const seed = readEnv("CAUSET_SEED");
  const runs = readEnv("CAUSET_RUNS");
  return {
    ...c,
    ...(seed === undefined ? {} : { seed }),
    ...(runs === undefined ? {} : { runs }),
  };
}

/**
 * Runs `f` on generated choices until a run fails or `config.runs` runs
 * passed, after `fromEnv`. A failure is shrunk; then the seed and the
 * shrunk choices are printed, and the shrunk run is made once more, so its
 * own error fails the test. Throws, too, when `f` rejects more runs than
 * allowed, when a run is not deterministic, or when the shrunk run passes on
 * that last replay (the run is not repeatable: are all its Services
 * simulated?).
 */
export function check(f: Property): void;
export function check(config: Partial<Config>, f: Property): void;
export function check(first: Partial<Config> | Property, second?: Property): void {
  const [given, f] = typeof first === "function" ? [{}, first] : [first, second as Property];
  const config = fromEnv(given);
  const found = search(config, f);
  if (found === undefined) return;
  if (found.detail !== undefined) {
    throw new Error(
      `causet/test check: the run with seed ${found.seed} is not deterministic: made twice from the same ${found.original} choices, ${found.detail}. Something in it reads what its choices do not decide (the system clock, Math.random, a timer's or a promise's timing). Repeat it with CAUSET_SEED=${found.seed}`,
    );
  }
  const list = `[${found.choices.join(", ")}]`;
  const call =
    found.maxSteps === defaultConfig.maxSteps
      ? `replay(${list}, ...)`
      : `replay(${list}, ..., { maxSteps: ${found.maxSteps} })`;
  console.error(
    `causet/test check: the run with seed ${found.seed} failed (${found.key}); shrunk from ${found.original} choices to ${found.choices.length} in ${found.shrinks} runs. Repeat it with CAUSET_SEED=${found.seed} or\n    ${call}`,
  );
  replayFound(found, f);
  throw new Error(
    `the shrunk run of seed ${found.seed} (${found.key}) passed when replayed: the run is not repeatable (are all its Services simulated?)`,
  );
}

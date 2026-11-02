// What the running generated run knows about itself: its root inputs and
// their limit, the trace the determinism check compares, and the two ways a
// run ends early, a named failure and a rejection. JavaScript runs one
// thread, so this is module state, as it is thread-local in the other ports.

import { errorMessage, locationOf } from "../errors.ts";

/**
 * A run's failure, named: what `check` keys a failure by, and what
 * shrinking keeps failing the same way. Node and group invariants throw
 * it; a test may too, with `fail`. Any other error is keyed by where it was
 * thrown.
 */
export class Failed extends Error {
  /** What failed, the same however the run that reached it was made. */
  readonly key: string;

  constructor(key: string, message: string) {
    super(message);
    this.name = "Failed";
    this.key = key;
  }
}

/** Thrown by `Rng.reject`: a run the generator rejects, counted neither as a run nor as a failure. */
export class Rejected extends Error {
  constructor() {
    super("the run was rejected");
    this.name = "Rejected";
  }
}

/** Fails the run with `key` and `message`. */
export function fail(key: string, message: string): never {
  throw new Failed(key, message);
}

interface RunState {
  /** Root inputs so far in this run, over every Node. */
  steps: number;
  /** Their limit, while `check`, `search` or `replay` runs; none otherwise. */
  maxSteps: number | undefined;
  /**
   * While a run is checked for determinism: every node's executions,
   * refusals and inline calls, with their messages, in order.
   */
  trace: string[] | undefined;
}

/** @internal */
export const run: RunState = { steps: 0, maxSteps: undefined, trace: undefined };

/** @internal Records what a node's Store did, while a run's executions are kept. */
export function record(line: () => string): void {
  if (run.trace !== undefined) run.trace.push(line());
}

/** @internal Counts a root input; past the run's step limit, fails the run. */
export function countStep(node: string): void {
  run.steps++;
  const max = run.maxSteps;
  if (max !== undefined && run.steps > max) {
    fail(
      "step budget",
      `node ${node}: the run took more than ${max} root inputs (config.maxSteps)`,
    );
  }
}

// This package's source directory, as `locationIn` prints a file: a place in
// it is causet's own code, which runs every application's code, so the
// message must tell failures there apart.
const sourceDirectory = new URL("..", import.meta.url).href.replace(/^file:\/\//, "");
const guideDirectory = `${sourceDirectory}guide/`;

/**
 * @internal Where a failure happened, to key it by: `file:line`, with the
 * message added when that is causet's own code or no place is known.
 */
export function place(location: string | undefined, message: string): string {
  if (location === undefined) return `an unknown place: ${message}`;
  const own = location.startsWith(sourceDirectory) && !location.startsWith(guideDirectory);
  return own ? `${location}: ${message}` : location;
}

/** @internal The key of an error a run threw that is not a `Failed`. */
export function panicKey(error: unknown): string {
  return `panic at ${place(locationOf(error), errorMessage(error))}`;
}

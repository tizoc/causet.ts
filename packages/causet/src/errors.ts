// Errors as values, the throwing variants' words, and the error an
// observer's throw inside a reducer is wrapped in.

import { locationIn } from "./bug.ts";
import type { DispatchOutcome } from "./component.ts";
import type { ExecutionId } from "./ids.ts";
import type { Boundary } from "./observe.ts";

/** Why a Store call did nothing. */
export type DispatchError =
  /** The Mount was resolved against another Protocol. */
  | { readonly kind: "foreignMount" }
  /** The Event bus was made for another Protocol. */
  | { readonly kind: "foreignBus" }
  /** The Store has faulted; this is the fault's message. Its bus closed as it did. */
  | { readonly kind: "faulted"; readonly message: string };

/** What a dispatch did, or why it did nothing. */
export type DispatchResult =
  | { readonly ok: true; readonly outcome: DispatchOutcome }
  | { readonly ok: false; readonly error: DispatchError };

/** How many Events a drain delivered, or why it delivered none. */
export type DrainResult =
  | { readonly ok: true; readonly delivered: number }
  | { readonly ok: false; readonly error: DispatchError };

export const executed: DispatchResult = Object.freeze({ ok: true, outcome: "executed" });
export const disabled: DispatchResult = Object.freeze({ ok: true, outcome: "disabled" });
export const foreignMount: { readonly ok: false; readonly error: DispatchError } = Object.freeze({
  ok: false,
  error: Object.freeze({ kind: "foreignMount" }),
});
export const foreignBus: { readonly ok: false; readonly error: DispatchError } = Object.freeze({
  ok: false,
  error: Object.freeze({ kind: "foreignBus" }),
});

/** A dispatch error in words, for the throwing variants. */
export function dispatchErrorMessage(error: DispatchError): string {
  switch (error.kind) {
    case "foreignMount":
      return "causet: a Mount of another Protocol";
    case "foreignBus":
      return "causet: a bus of another Protocol";
    case "faulted":
      return `causet: the Store faulted: ${error.message}`;
  }
}

/** What `Registry.freeze` refuses. */
export type Problem =
  | { readonly kind: "rootRegisteredTwice" }
  | { readonly kind: "noRoot" }
  /** The root reports Outputs, but it has no parent to lower them. */
  | { readonly kind: "rootHasOutputs" }
  /** Two slots of one parent share a name. */
  | { readonly kind: "slotBoundTwice"; readonly path: string }
  /** The child reports Outputs and the slot binds no lowerer. */
  | { readonly kind: "noLowerer"; readonly path: string }
  /** The component reads facts and its slot binds none, or it is the root, which no slot holds. */
  | { readonly kind: "noFacts"; readonly path: string }
  /**
   * The slot binds facts and the component does not declare that it reads
   * them (`readsFacts`), so another slot could omit them unreported.
   */
  | { readonly kind: "undeclaredFacts"; readonly path: string }
  | { readonly kind: "eventRegisteredTwice"; readonly path: string; readonly event: string }
  | { readonly kind: "instanceCollision"; readonly first: string; readonly second: string }
  /** A component with Effects whose Service no projection reaches at `at`. */
  | { readonly kind: "noServiceProjection"; readonly path: string; readonly at: string }
  /** The component mounted at `path` has a `register` that returned a promise: it must register everything before it returns. */
  | { readonly kind: "asyncRegister"; readonly path: string }
  /** A root guard's path (`Registry.admit`) names no mount. */
  | { readonly kind: "rootGuardNoMount"; readonly path: string }
  /**
   * A root guard's path starts at another root (its path is then `/`), or
   * reaches a mount of another component than its type says.
   */
  | { readonly kind: "rootGuardOtherComponent"; readonly path: string }
  /** A root guard on the root itself, whose own `isEnabled` already reads the whole State. */
  | { readonly kind: "rootGuardOnRoot" }
  /** Two root guards on the mount at `path`. */
  | { readonly kind: "rootGuardTwice"; readonly path: string };

/** A problem in words. */
export function problemMessage(problem: Problem): string {
  switch (problem.kind) {
    case "rootRegisteredTwice":
      return "root registered twice";
    case "noRoot":
      return "no root component";
    case "rootHasOutputs":
      return "the root component's Output must be never";
    case "slotBoundTwice":
      return `slot ${problem.path} bound twice`;
    case "noLowerer":
      return `${problem.path} reports Outputs but has no lowerer`;
    case "noFacts":
      return `${problem.path} reads facts but no slot binds them`;
    case "undeclaredFacts":
      return `${problem.path} is given facts but does not declare that it reads them (\`readsFacts\`)`;
    case "eventRegisteredTwice":
      return `${problem.path} registered Event ${problem.event} twice`;
    case "instanceCollision":
      return `InstanceId collision: ${problem.first} and ${problem.second}`;
    case "noServiceProjection":
      return `${problem.path} has Effects but no Service projection reaches it at ${problem.at}`;
    case "asyncRegister":
      return `${problem.path}'s register returned a promise; it must register everything before it returns`;
    case "rootGuardNoMount":
      return `root guard on ${problem.path}: no such mount`;
    case "rootGuardOtherComponent":
      return `root guard on ${problem.path}: the mount holds another component type`;
    case "rootGuardOnRoot":
      return "root guard on /: use the root's own isEnabled";
    case "rootGuardTwice":
      return `two root guards on ${problem.path}`;
  }
}

/** Why a path did not resolve. */
export type ResolveError =
  /** No slot `name` under the mount at `under`. */
  | { readonly kind: "noMount"; readonly name: string; readonly under: string }
  /**
   * The mount at `path` holds another component than the path says, or the
   * path starts at another root (`path` is then `/`).
   */
  | { readonly kind: "otherComponent"; readonly path: string };

/**
 * An observer's throw inside a reducer, wrapped with its place, so that a
 * reducer that catches it cannot mistake it for its own, and the fault is
 * placed at the observer only if this very error ends the root input, or
 * leaves an Effect's dispatch.
 */
export class ObserverPanic extends Error {
  readonly at: ExecutionId;
  readonly boundary: Boundary;
  readonly mount: number;
  readonly error: unknown;
  readonly location: string | undefined;

  constructor(at: ExecutionId, boundary: Boundary, mount: number, error: unknown) {
    super(errorMessage(error));
    this.name = "ObserverPanic";
    this.at = at;
    this.boundary = boundary;
    this.mount = mount;
    this.error = error;
    this.location = locationOf(error);
  }
}

/** A fault's message for a thrown value: an error's message, a string itself, anything else printed. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return String(error);
  } catch {
    return "panic";
  }
}

export function locationOf(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.stack === undefined) return undefined;
  const { file, line } = locationIn(error.stack);
  return file === "" ? undefined : `${file}:${line}`;
}

export function isThenable(value: unknown): boolean {
  return (
    value !== undefined &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

// Observes a promise a hook returned and drops its rejection, as a throw
// from the same hook is dropped.
export function ignoreRejection(result: unknown): void {
  if (result !== undefined && isThenable(result)) {
    try {
      (result as PromiseLike<unknown>).then(undefined, () => {});
    } catch {
      // A `then` that throws has nothing left to reject later.
    }
  }
}

// What a hook returned, refused when it is a promise: every hook runs to
// completion before the Store goes on. The type of a `void` hook accepts an
// async function, so the check is at run time. The promise is observed
// before the refusal is thrown: its rejection is then part of the fault the
// refusal causes, not an unhandled rejection that ends the process.
export function checkSynchronous(result: unknown, what: string): void {
  if (result !== undefined && isThenable(result)) {
    ignoreRejection(result);
    throw new Error(`causet: ${what} returned a promise; it must run to completion synchronously`);
  }
}

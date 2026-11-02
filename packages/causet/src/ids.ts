// Identities. Times are nanoseconds since 1970 in a `number`: exact below
// 2^53, which every manual clock in a test stays under; a system clock's
// reading near 1.7e18 is a whole number in steps of 256 ns, and still never
// goes back. Execution IDs, request indices and sessions are counters.
// Instance IDs are xxh3-64 hashes, computed once per mount at freeze, so
// they are `bigint`s, as wide as the other ports' and equal to them.

import { debugCustom } from "./debug.ts";

/** Nanoseconds since the Unix epoch. */
export type Timestamp = number;

/**
 * One execution's number in its Store's run: 1, 2, 3, ... in the order
 * executions start, so it orders the whole run. Its time is separate
 * (`Meta.time`); a new Store counts from 1 again, and its session tells the
 * two runs apart.
 */
export type ExecutionId = number;

/** A mount's identity: xxh3-64 of its path, the same in every run and every port. */
export type InstanceId = bigint;

/**
 * One Store run's identity. Request IDs and reply routes carry it, so an
 * answer meant for another run is told apart.
 */
export type SessionId = number;

/** An instance ID as the other ports print it: 16 lower-case hex digits. */
export function formatInstance(id: InstanceId): string {
  return id.toString(16).padStart(16, "0");
}

/**
 * A request identity made by a reducer (`ctx.newRequest()`): its run, its
 * execution, and its number within that execution, shared with children
 * called inline. Request IDs are values: compare them with `equals`, never
 * with `===`.
 */
export class RequestId {
  /** The Store run that made it. */
  readonly session: SessionId;
  /** The execution whose reducer made it. */
  readonly execution: ExecutionId;
  /** Its number within that execution, shared with children called inline. */
  readonly index: number;

  constructor(session: SessionId, execution: ExecutionId, index: number) {
    this.session = session;
    this.execution = execution;
    this.index = index;
  }

  /** Orders request IDs by session, then execution, then index: the order they were made in. */
  static compare(a: RequestId, b: RequestId): number {
    if (a.session !== b.session) return a.session < b.session ? -1 : 1;
    if (a.execution !== b.execution) return a.execution < b.execution ? -1 : 1;
    if (a.index !== b.index) return a.index < b.index ? -1 : 1;
    return 0;
  }

  /** Whether the two name the same request. */
  equals(other: RequestId): boolean {
    return (
      this.session === other.session &&
      this.execution === other.execution &&
      this.index === other.index
    );
  }

  /** A short form for messages and tests: `R(session,execution,index)`. */
  toString(): string {
    return `R(${this.session},${this.execution},${this.index})`;
  }

  /** Rust's `Debug` form, as the Rust port prints a `RequestId`. */
  [debugCustom](): string {
    return `RequestId { session: SessionId(${this.session}), execution: ExecutionId(${this.execution}), index: ${this.index} }`;
  }
}

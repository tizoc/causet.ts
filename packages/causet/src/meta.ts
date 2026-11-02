// Execution metadata: what every reducer, handler and observer learns about
// the execution it runs in.

import type { ExecutionId, InstanceId, Timestamp } from "./ids.ts";

/** The kind of an execution. Outputs are lowered in place and are never executions. */
export type Category = "action" | "effect" | "event";

/**
 * Who emitted an item: the execution, the component (an inline child's
 * emissions carry the child), and the item's position among the emissions.
 */
export interface Origin {
  /** The execution that emitted it. */
  readonly causal: ExecutionId;
  /** The mount whose code emitted it. */
  readonly component: InstanceId;
  /**
   * Its position in the emitting execution's emissions, inline children's
   * included. A refused queued Action or an ignored Output leaves its gap.
   */
  readonly emissionOrdinal: number;
  /** Its position among the Actions one Output was lowered to; 0 otherwise. */
  readonly loweringOrdinal: number;
}

/** One execution's metadata. */
export interface Meta {
  /** Its number in the Store's run: 1, 2, 3, ... as executions start. */
  readonly id: ExecutionId;
  /** Active frames including this one: a root input is at depth 1. */
  readonly depth: number;
  /**
   * The Store's clock as it started, never before the execution before it.
   * Reducers read time here, never from the system clock.
   */
  readonly time: Timestamp;
  /** `undefined` for a root input, which is self-caused. */
  readonly origin: Origin | undefined;
}

/** The execution that caused this one; its own ID for a root input. */
export function causalExecutionId(meta: Meta): ExecutionId {
  return meta.origin === undefined ? meta.id : meta.origin.causal;
}

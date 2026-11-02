// The causet/projection entry point: projections of an ordered log of
// records into derived facts, the receiving side of observability, where
// stored reports are turned into the facts an application queries or alerts
// on.
//
// - A `Projection` folds records, in log order, into outputs, each with a
//   key, keeping recent context bounded by a retention window of event
//   time. It follows the determinism guide: ordered collections, no I/O, no
//   wall clock; time is the records' own.
// - A `Projector` feeds each record to its projections, and after a restart
//   warms their context up from the stored window, dropping what that would
//   output.
// - `checkRestarts` checks the property restarts rely on: after a restart, a
//   projection outputs exactly what an uninterrupted pass did.
// - `checkIncremental` checks the property incremental projections rely on:
//   what a projection stores for a key, having recomputed only what each
//   record changed, is what recomputing it from every record gives.
//
// Storage, the cursor, checkpoints and delivery are the application's, and
// so are the contracts that keep them sound. A record's outputs are stored
// before, or atomically with, the cursor's advance past it, and processing
// resumes strictly after the cursor. A receiver that stores outputs before
// advancing the cursor writes some again after a crash, which is safe only
// if its writes are duplicate-safe and restart equivalence holds. A restart
// rebuilds context, never history, so what a warm-up outputs is dropped. A
// rebuild recomputes outputs only where their records are still stored:
// from the log's beginning, or from a checkpoint.

export {
  type CheckResult,
  checkIncremental,
  checkRestarts,
  checkRestartsWith,
  type Difference,
  differenceMessage,
  type IncrementalCheck,
  type Mismatch,
  mismatchMessage,
  type OutputOf,
  type Projection,
  Projector,
  structuralEqual,
} from "./projection.ts";

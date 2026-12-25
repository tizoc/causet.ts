// The causet/observers entry point: observing a Store, and logging and
// execution statistics as observers.
//
// - `Observer` and what it is told: an `Execution` with its message's
//   payload (`Payload` and `payloadAs` are at the root), a `Refusal`, an
//   `InlineCall`, a fault, the bus's depths and a `BugReport`, each placed
//   by its `Boundary` or `Phase`.
// - `TraceLog` and `BugLog`: observers that keep what they are told, for
//   tests; `setBugHook`: where bug reports made outside any Store go.
// - `Logger`: one log record per execution on the `causet.exec` target, at
//   the level the message chooses, with the fields it selects, captured at
//   start; refused Actions, inline calls and bug reports too. Records go to
//   a `LogSink`, which an application adapts to its own logging.
// - `Stats`: per-type, per-kind counts and durations on one combined
//   execution timeline.
// - `logAt`: application logs stamped with the scheduler time, for reducers
//   and handlers, which never read system time.

export { defaultBugHook, setBugHook } from "../bug.ts";
export type { InstanceId } from "../ids.ts";
export type { Category, Origin } from "../meta.ts";
export {
  type Boundary,
  BugLog,
  type BugPlace,
  type BugReport,
  type BusDepths,
  type Execution,
  type FactsInfo,
  type FaultInfo,
  type InlineCall,
  type InlineEntry,
  type Observer,
  type Phase,
  Phases,
  type Refusal,
  type RefusalEntry,
  type RefusedBy,
  type SentFrom,
  sentExecution,
  type TraceEntry,
  TraceLog,
} from "../observe.ts";
export {
  atLeast,
  type ConsoleLike,
  consoleSink,
  formatRecord,
  type LogRecord,
  type LogSink,
  type LogValue,
  logAt,
  logSink,
  MemorySink,
  setLogSink,
  silentSink,
  TARGET,
} from "./log.ts";
export { Logger, type LoggerOptions } from "./logger.ts";
export {
  type ByType,
  DURATION_BOUNDS,
  DURATION_RANGE_NAMES,
  DurationRanges,
  type RangeStats,
  Stats,
  type StatsSnapshot,
} from "./stats.ts";

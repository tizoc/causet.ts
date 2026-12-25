// Causet: event-driven systems as explicit, composable state machines, with
// deterministic simulation built in.
//
// The root holds what an application writes: components and their
// messages, contexts and metadata, registration, a Store and its inputs,
// time, one transition under test, and bug reports. The rest is grouped by
// what it is for:
//
// - `causet/observers`: what an observer is told, the trace and bug logs,
//   and the logging and statistics observers.
// - `causet/hosting`: driving a Store from a host and building its bus by
//   hand: readiness, the bus's lanes and held Events, a driven timer's
//   control. `Store.start` and `Store.open` make a bus of their own.
// - `causet/invariants`: what a Store's invariants are told, and taking them
//   to the Store that replaces it.
// - `causet/test`, `causet/projection`, `causet/guide`: simulation,
//   projections of a stored log, and the guide's shop (its example
//   application, not a stable API).

export { type BugFields, bugCondition } from "./bug.ts";
export { Reply, type SendError, type SendResult, Sink } from "./bus.ts";
export { type Clock, ClockOffset, ManualClock, systemClock } from "./clock.ts";
export {
  type ActionOf,
  type AnyComponent,
  Child,
  type ChildBinding,
  type ChildCall,
  type Component,
  type ComponentDef,
  type ComputeFacts,
  type Ctx,
  child,
  component,
  type DispatchOutcome,
  type EffectCtx,
  type EffectOf,
  type Emission,
  type FactsOf,
  field,
  identityLens,
  type Lens,
  lens,
  type OptionalLens,
  type Outcome,
  type OutputOf,
  optionalLens,
  Path,
  type Port,
  type ReadsFacts,
  type Registrar,
  rootPath,
  type ServiceOf,
  type SlotBinding,
  type StateOf,
} from "./component.ts";
export * as Debug from "./debug.ts";
export { type DebugPrintable, debugCustom } from "./debug.ts";
export {
  type DispatchError,
  type DispatchResult,
  type DrainResult,
  dispatchErrorMessage,
  type Problem,
  problemMessage,
  type ResolveError,
} from "./errors.ts";
export { Harness, type Reduction } from "./harness.ts";
export { type ExecutionId, RequestId, type SessionId, type Timestamp } from "./ids.ts";
export {
  type FieldNameOf,
  type FieldSpec,
  type KindOf,
  type Level,
  type LogField,
  type Message,
  type MessageOptions,
  message,
  type Nested,
  never,
  type Payload,
  payloadAs,
  type VariantOf,
} from "./message.ts";
export { causalExecutionId, type Meta } from "./meta.ts";
export { Pending } from "./pending.ts";
export { type FreezeResult, Mount, Protocol, Registry } from "./protocol.ts";
export { type Compare, type NaturalKey, naturalOrder, SortedMap, SortedSet } from "./sorted.ts";
export {
  type Started,
  type StartOptions,
  type StartResult,
  Store,
  type StoreOptions,
} from "./store.ts";
export { Timer, type TimerFired, timerFired } from "./timer.ts";

// The causet/hosting entry point: driving a Store from a host, and building
// its Event bus by hand. `Store.start` and `Store.open` make a bus of their
// own; these are for the rest.
//
// - `eventBus`: a bus for a chosen session or worker capacity, given to
//   `Store.create`; `heldBus`, one whose Events wait until a test releases
//   them (`Held`, `HeldEvent`).
// - `EventReadiness`: whether a Store has Events to drain, and a
//   subscription that wakes the host's driver when it does.
// - `Lane`: the Store lane and the worker lane a sent Event waits in.
// - `TimerControl`: a simulated or host-driven timer's control
//   (`Timer.simulated`, `Timer.driven`).

export {
  type EventAvailability,
  EventReadiness,
  Held,
  type HeldEvent,
  Inbox,
  type Lane,
  type ReadinessSubscribeResult,
  type ReadinessSubscription,
  type ReleaseError,
  type ReleaseResult,
} from "../bus.ts";
export { type Bus, type BusOptions, eventBus, heldBus } from "../protocol.ts";
export { DEFAULT_WORKER_CAPACITY } from "../store.ts";
export { TimerControl } from "../timer.ts";

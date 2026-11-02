// The causet/test entry point: automatic bug finding through generated
// simulations on the real Store. Supply the possible operations and
// application invariants; `check` generates seeded runs, checks the
// invariants and shrinks failures into choices that `replay` repeats.
//
// - `Node`: a Store on a held bus, with a chosen session and a shared
//   clock, from supplied State and Services. Any component can be its root,
//   so a composite runs its real children. Every Event a Service or a test
//   sends is held until the test delivers it, and the application's
//   invariants are checked after every root input.
// - `Scenario`: drives several nodes on one virtual clock. It delivers held
//   Events (by default in the order the bus's lanes would run them, see
//   `nextInQueueOrder`), advances the clock to the next timer deadline or to
//   the next time the application's `World` names, and stops at a
//   predicate, a time or a step budget, saying what is left when progress
//   stops.
// - `Rng`: a seeded generator, for the choices a scenario or a simulated
//   network makes; `Rng.split` gives the world a stream of its own.
// - `Swarm`: the step kinds a run uses, drawn once per run, so runs differ
//   in what they stress.
// - `InFlight`: a simulated world's messages in flight, due in order of time
//   and of sending, kept in order per channel.
// - `Group`: invariants across nodes, over the views they publish.
// - `check`: generated runs, drawn from one stream of choices, checked after
//   every root input, and a failing run shrunk to a small list of choices
//   that `replay` repeats.
//
// A scenario repeats from its seed, its starting fixture and any explicit
// choices only when every Service in it is simulated.

export {
  type Config,
  check,
  defaultConfig,
  type Found,
  fromEnv,
  type Property,
  replay,
  replayFound,
  search,
} from "./generate.ts";
export { Group, type GroupCheck, type GroupStep } from "./group.ts";
export { Node, type NodeOptions, nextInQueueOrder, type RestartOptions } from "./node.ts";
export { Rng, Swarm } from "./rng.ts";
export { Failed, fail, Rejected } from "./run.ts";
export {
  type Candidate,
  type Chooser,
  type Driven,
  InFlight,
  noWorld,
  type RunUntil,
  Scenario,
  type Step,
  type Stop,
  type World,
} from "./scenario.ts";

// The Store: a runtime holding one Protocol's State and Services, running
// root inputs one at a time, each to completion; its invariants; and the
// loop that drains its bus as Events come.

import {
  callerLocation,
  enterBugScope,
  intoReport,
  leaveBugScope,
  type PendingBug,
  takeBugs,
} from "./bug.ts";
import { EventReadiness, type Inbox, type Sink } from "./bus.ts";
import { type Clock, systemClock } from "./clock.ts";
import type { ActionOf, AnyComponent, Component, DispatchOutcome, Path } from "./component.ts";
import {
  checkSynchronous,
  type DispatchError,
  type DispatchResult,
  type DrainResult,
  disabled,
  dispatchErrorMessage,
  errorMessage,
  executed,
  foreignBus,
  foreignMount,
  type Problem,
  type ResolveError,
} from "./errors.ts";
import type { ExecutionId, SessionId, Timestamp } from "./ids.ts";
import { Core, fromRoot, Refused } from "./kernel.ts";
import type { Category } from "./meta.ts";
import { type Observer, observerPhase, type Phase } from "./observe.ts";
import { eventBus, type Mount, type Protocol, Registry } from "./protocol.ts";

/** When an invariant is checked. */
export type InvariantStep =
  /** As it is added, on the State as it is. */
  | { readonly step: "added" }
  /**
   * As it is moved into a new Store, with its memory, after a restart: the
   * State is the restored one, and no root input has run yet.
   */
  | { readonly step: "restored" }
  /** After a root input settled. */
  | {
      readonly step: "settled";
      readonly execution: ExecutionId;
      readonly category: Category;
      readonly path: string;
      readonly kind: string;
      readonly time: Timestamp;
    };

/** What an invariant says of the State: what is wrong, or nothing. */
export type InvariantCheck<S> = (state: S, step: InvariantStep) => string | undefined;

interface Invariant<S> {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly check: InvariantCheck<S>;
  disabled: boolean;
}

const addedStep: InvariantStep = Object.freeze({ step: "added" });
const restoredStep: InvariantStep = Object.freeze({ step: "restored" });

/**
 * A Store's invariants with their memory, taken out to move into the Store
 * that replaces it after a restart (`Store.takeInvariants`).
 */
// A type-only key: it keeps the State type in the published declarations,
// whose internal fields are stripped.
declare const invariantsState: unique symbol;

export class Invariants<S> {
  /** The State type these were registered for. It has no value. */
  declare readonly [invariantsState]?: (state: S) => S;

  /** @internal */
  readonly list: readonly Invariant<S>[];

  /** @internal */
  static make<S>(list: readonly Invariant<S>[]): Invariants<S> {
    return new Invariants(list);
  }

  private constructor(list: readonly Invariant<S>[]) {
    this.list = list;
  }

  /** How many there are. */
  get length(): number {
    return this.list.length;
  }

  /** Whether there are none. */
  isEmpty(): boolean {
    return this.list.length === 0;
  }
}

/**
 * What `Store.start` and `Store.open` start a Store from: they make its bus
 * themselves, so these options take no inbox.
 */
export interface StartOptions<S, Svc> {
  /** The initial State: the root's. */
  readonly state: S;
  /** The Services: the root's, projected to each mount. */
  readonly services: Svc;
  /** The execution clock; the system's by default. */
  readonly clock?: Clock;
  /**
   * Never given: the Store drains a bus of its own, so an inbox here would
   * go undrained, and every Event sent to its sink would be lost. `start`
   * and `open` throw when one is given; a bus made by hand goes to
   * `Store.create`.
   */
  readonly inbox?: never;
}

/** What a Store is made from, besides its Protocol: `create` drains the bus it is given. */
export interface StoreOptions<S, Svc> {
  /** The initial State: the root's. */
  readonly state: S;
  /** The Services: the root's, projected to each mount. */
  readonly services: Svc;
  /** The execution clock; the system's by default. */
  readonly clock?: Clock;
  /** The inbox of a bus made for the same Protocol. */
  readonly inbox: Inbox;
}

// `start` and `open` make the Store's bus: an inbox given to them, which the
// types refuse, would be replaced, and the Events sent to its sink never
// delivered.
function refuseInbox(options: object, call: string): void {
  if ((options as { readonly inbox?: unknown }).inbox !== undefined) {
    throw new Error(
      `causet: ${call} makes the Store's bus and takes no inbox; give a bus made by hand to Store.create`,
    );
  }
}

/**
 * A started Store, and the sending side of its bus, for Events nobody asked
 * for: the host's own input, or a Service's that listens (a socket, say). An
 * answer to an Effect goes through the `Reply` its context makes instead.
 */
export interface Started<S, Svc> {
  readonly store: Store<S, Svc>;
  readonly sink: Sink;
}

/** The result of `Store.start`: the Store and its sink, or every registration problem. */
export type StartResult<S, Svc> =
  | ({ readonly ok: true } & Started<S, Svc>)
  | { readonly ok: false; readonly problems: readonly Problem[] };

/**
 * The worker lane's capacity on a bus `Store.start` and `Store.open` make:
 * how many Events sent from outside the Store's run wait before a send fails.
 */
export const DEFAULT_WORKER_CAPACITY = 1024;

/**
 * A runtime holding one Protocol's State and Services. It runs root inputs
 * one at a time, each to completion, with everything it causes, on the
 * caller's turn; it does nothing between calls.
 */
export class Store<S, Svc> {
  readonly #core: Core;
  readonly #sink: Sink;
  #faultResult: { readonly ok: false; readonly error: DispatchError } | undefined = undefined;
  #invariants: Invariant<S>[] = [];
  #running = false;

  private constructor(core: Core, sink: Sink) {
    this.#core = core;
    this.#sink = sink;
  }

  /**
   * A Store whose root component is `root`, starting from `state` with
   * `services`, and the sink for Events nobody asked for: `root`'s tree is
   * registered and frozen, and the Store drains a bus of its own (a worker
   * lane of `DEFAULT_WORKER_CAPACITY` Events, a fresh session). Fails with
   * the registration's problems. For root guards or several Stores on one
   * Protocol, freeze a `Registry` and use `open`; for a chosen session or a
   * held bus, `eventBus` or `heldBus` and `create`.
   */
  static start<S, Svc, A, E, O>(
    root: Component<S, Svc, A, E, O>,
    options: StartOptions<NoInfer<S>, NoInfer<Svc>>,
  ): StartResult<S, Svc> {
    refuseInbox(options, "Store.start");
    const registry = new Registry<S, Svc>();
    registry.root(root);
    const frozen = registry.freeze();
    if (!frozen.ok) return frozen;
    return { ok: true, ...Store.open(frozen.protocol, options) };
  }

  /** `start`, throwing with every registration problem in words. */
  static startOrThrow<S, Svc, A, E, O>(
    root: Component<S, Svc, A, E, O>,
    options: StartOptions<NoInfer<S>, NoInfer<Svc>>,
  ): Started<S, Svc> {
    refuseInbox(options, "Store.start");
    const registry = new Registry<S, Svc>();
    registry.root(root);
    return Store.open(registry.freezeOrThrow(), options);
  }

  /**
   * A Store for `protocol`, starting from `state` with `services`, and the
   * sink for Events nobody asked for. The Store drains a bus of its own, as
   * `start`'s does. A Store that replaces another, after a fault say, opens
   * on that one's `protocol`, so the mounts resolved so far stay valid.
   */
  static open<S, Svc>(
    protocol: Protocol<S, Svc>,
    options: StartOptions<NoInfer<S>, NoInfer<Svc>>,
  ): Started<S, Svc> {
    refuseInbox(options, "Store.open");
    const { sink, inbox } = eventBus(protocol, { workerCapacity: DEFAULT_WORKER_CAPACITY });
    const created = Store.create(protocol, { ...options, inbox });
    if (!created.ok) throw new Error("causet: the bus is made for this Protocol");
    return { store: created.store, sink };
  }

  /**
   * A Store for `protocol`, starting from `state` with `services`, draining
   * `inbox`: the explicit path, for a bus made by hand (`causet/hosting`).
   * The Store takes the inbox, even when it refuses it as `foreignBus` (and
   * closes its bus then); giving it to another Store throws.
   */
  static create<S, Svc>(
    protocol: Protocol<S, Svc>,
    options: StoreOptions<S, Svc>,
  ):
    | { readonly ok: true; readonly store: Store<S, Svc> }
    | { readonly ok: false; readonly error: DispatchError } {
    const inbox = options.inbox;
    if (inbox.claimed) throw new Error("causet: this inbox already belongs to a Store");
    inbox.claimed = true;
    if (inbox.sink.protocol.id !== protocol.id) {
      inbox.sink.lanes.close();
      return foreignBus;
    }
    const clock = options.clock ?? systemClock();
    const anchor = clock.now();
    const core = new Core(
      protocol as Protocol<unknown, unknown>,
      options.state,
      options.services,
      inbox.sink.session,
      inbox.sink.lanes,
      clock,
      anchor,
    );
    return { ok: true, store: new Store<S, Svc>(core, inbox.sink) };
  }

  /** `create`, throwing when the bus was made for another Protocol. */
  static createOrThrow<S, Svc>(
    protocol: Protocol<S, Svc>,
    options: StoreOptions<S, Svc>,
  ): Store<S, Svc> {
    const r = Store.create(protocol, options);
    if (r.ok) return r.store;
    throw new Error(dispatchErrorMessage(r.error));
  }

  /** The whole State. */
  get state(): S {
    return this.#core.state as S;
  }

  /** The Services. */
  get services(): Svc {
    return this.#core.services as Svc;
  }

  /**
   * The Protocol this Store runs. A Store that replaces it (after a fault,
   * say) opens on the same one, so the mounts resolved so far stay valid:
   * `Store.open(store.protocol, …)`.
   */
  get protocol(): Protocol<S, Svc> {
    return this.#core.proto as Protocol<S, Svc>;
  }

  /**
   * Adds an observer, called after those added before it, at the callbacks
   * it has now: one given to it later is not called.
   */
  addObserver(observer: Observer): void {
    this.#core.setObservers([...this.#core.listen.all, observer]);
  }

  /** Removes every observer. */
  clearObservers(): void {
    this.#core.setObservers([]);
  }

  /** Executions run so far: every Action, Effect and Event. */
  get executions(): number {
    return this.#core.executions;
  }

  /**
   * The fault's message, once the Store has faulted; it then refuses
   * everything. Its bus closed as it faulted: Events still queued were
   * discarded, and every later send fails with `closed`.
   */
  get fault(): string | undefined {
    return this.#core.fault;
  }

  /** Where the error that faulted it was thrown, as `file:line`, when its stack tells. */
  get faultLocation(): string | undefined {
    return this.#core.faultLocation;
  }

  /** This Store run's session. */
  get session(): SessionId {
    return this.#core.session;
  }

  /** The sending side of this Store's bus. */
  get sink(): Sink {
    return this.#sink;
  }

  /**
   * The mount at `path`, resolved with this Store's Protocol: a handle for
   * `dispatchTo` and the Event sink.
   */
  mount<C extends AnyComponent>(
    path: Path<C>,
  ):
    | { readonly ok: true; readonly mount: Mount<C> }
    | { readonly ok: false; readonly error: ResolveError } {
    return this.#core.proto.resolve(path);
  }

  /** `mount`, throwing when the path names no mount of its component. */
  mountOrThrow<C extends AnyComponent>(path: Path<C>): Mount<C> {
    return this.#core.proto.resolveOrThrow(path);
  }

  /**
   * Closes the bus: Events still queued or held are discarded, senders
   * waiting for room give up with `closed`, and every later send fails with
   * `closed`.
   */
  close(): void {
    this.#core.lanes.close();
  }

  // --- invariants

  #checkInvariants(invariants: readonly Invariant<S>[], step: InvariantStep): void {
    if (invariants.length === 0 || this.#core.fault !== undefined) return;
    const core = this.#core;
    const s = core.state as S;
    const at = step.step === "settled" ? step.execution : undefined;
    const root = core.mount(0);
    const deliver = (phase: Phase, p: PendingBug): void => {
      const report = intoReport(p, {
        phase,
        at,
        component: root.instance,
        path: root.path,
        sequence: core.bugs++,
      });
      core.notifyBug(report);
    };
    enterBugScope();
    try {
      for (const inv of invariants) {
        if (inv.disabled) continue;
        let outcome: string | undefined;
        let threw = false;
        let error: unknown;
        try {
          outcome = inv.check(s, step);
        } catch (e) {
          threw = true;
          error = e;
        }
        const phase: Phase = { kind: "invariant", name: inv.name };
        for (const p of takeBugs()) deliver(phase, p);
        let failed: { phase: Phase; message: string } | undefined;
        if (threw) {
          inv.disabled = true;
          failed = {
            phase: { kind: "invariantPanic", name: inv.name },
            message: `the checker panicked and is disabled: ${errorMessage(error)}`,
          };
        } else if (typeof outcome === "string") {
          failed = { phase, message: outcome };
        }
        if (failed !== undefined) {
          deliver(failed.phase, {
            message: failed.message,
            fields: [["invariant", inv.name]],
            file: inv.file,
            line: inv.line,
            tag: undefined,
          });
        }
      }
    } finally {
      leaveBugScope();
    }
  }

  /**
   * Checks `check` now (`added`), then after every root input settles. A
   * failure is not a fault: it is reported as a bug at phase `invariant`,
   * with the place `addInvariant` was called from, and the Store goes on. A
   * checker that throws is reported at `invariantPanic` and disabled. A test
   * that must stop at a violation watches the bug reports.
   */
  addInvariant(name: string, check: InvariantCheck<S>): void {
    const { file, line } = callerLocation();
    const inv: Invariant<S> = { name, file, line, check, disabled: false };
    this.#invariants.push(inv);
    this.#checkInvariants([inv], addedStep);
  }

  /**
   * Takes the invariants out, with their memory, for the Store that
   * replaces this one after a restart. This Store has none left.
   */
  takeInvariants(): Invariants<S> {
    const taken = this.#invariants;
    this.#invariants = [];
    return Invariants.make(taken);
  }

  /**
   * Moves invariants taken from a previous Store into this one and runs
   * each on the restored State (`restored`), before any root input. Those
   * disabled there stay disabled. Give a set of them to one Store only:
   * they keep their memory, which two Stores would share.
   */
  restoreInvariants(invariants: Invariants<S>): void {
    this.#invariants.push(...invariants.list);
    this.#checkInvariants(invariants.list, restoredStep);
  }

  #settled(
    execution: ExecutionId,
    time: Timestamp,
    category: Category,
    mount: number,
    kind: string,
  ): void {
    if (this.#invariants.length === 0) return;
    const path = this.#core.mount(mount).path;
    this.#checkInvariants(this.#invariants, {
      step: "settled",
      execution,
      category,
      path,
      kind,
      time,
    });
  }

  // --- root inputs

  #enter(): DispatchResult | undefined {
    if (this.#core.fault !== undefined) return this.#faulted(undefined);
    if (this.#running) {
      throw new Error("causet: a Store called from inside its own root input");
    }
    this.#running = true;
    this.#core.lanes.running = true;
    enterBugScope();
    return undefined;
  }

  #leave(): void {
    leaveBugScope();
    this.#running = false;
    this.#core.lanes.running = false;
  }

  // The root input ended with a throw, or after its fault: the fault is
  // recorded unless it was already, where an Effect's dispatch let the throw
  // go (the first one wins), and what the root input left open is closed.
  #faulted(e: unknown): { readonly ok: false; readonly error: DispatchError } {
    const core = this.#core;
    core.recordFault(e);
    core.reset();
    if (this.#faultResult === undefined) {
      const message = core.fault ?? "";
      this.#faultResult = { ok: false, error: { kind: "faulted", message } } as const;
    }
    return this.#faultResult;
  }

  /**
   * Dispatches an Action to `mount` as a root input: reads the clock,
   * checks admission, and runs it with everything it causes before
   * returning. A throw anywhere in that work faults the Store.
   */
  dispatchTo<C extends AnyComponent>(mount: Mount<C>, action: ActionOf<C>): DispatchResult {
    const core = this.#core;
    if (mount.protocolId !== core.proto.id) return foreignMount;
    const refused = this.#enter();
    if (refused !== undefined) return refused;
    try {
      let now: Timestamp;
      let id: ExecutionId;
      let kind = "";
      try {
        now = core.clockTime();
        const st = core.admit(mount.index, action, undefined, undefined, now);
        if (st instanceof Refused) {
          if (core.listen.actionRefused.length !== 0)
            core.refused(mount.index, action, fromRoot, st.by, now);
          return disabled;
        }
        if (this.#invariants.length !== 0) kind = mount.component.actions.kind(action);
        id = core.runAction(mount.index, st, action, undefined, now);
      } catch (e) {
        return this.#faulted(e);
      }
      if (core.fault !== undefined) return this.#faulted(undefined);
      this.#settled(id, now, "action", mount.index, kind);
      return executed;
    } finally {
      this.#leave();
    }
  }

  /** `dispatchTo`, throwing on an error. */
  dispatchOrThrow<C extends AnyComponent>(mount: Mount<C>, action: ActionOf<C>): DispatchOutcome {
    const r = this.dispatchTo(mount, action);
    if (r.ok) return r.outcome;
    throw new Error(dispatchErrorMessage(r.error));
  }

  /**
   * Delivers up to `max` Events, Store lane first, each as its own root
   * input: its adapter runs, and what it emits drains fully before the next
   * Event. It never waits: with nothing on the bus it returns 0 at once.
   */
  drainEvents(max: number): DrainResult {
    const core = this.#core;
    const refused = this.#enter();
    if (refused !== undefined) return refused as DrainResult;
    try {
      const lanes = core.lanes;
      const os = core.listen.bus;
      if (os.length !== 0) {
        const depths = {
          storeLane: lanes.storeLength(),
          workerLane: lanes.workerLength(),
          rejectedFull: lanes.rejectedFull,
        };
        lanes.rejectedFull = 0;
        try {
          core.setSpecial(undefined, observerPhase("bus"), 0);
          for (let i = 0; i < os.length; i++) {
            checkSynchronous((os[i] as Observer).bus?.(depths), "an observer");
          }
          core.endObservers(undefined, "bus", 0);
        } catch (e) {
          return this.#faulted(e);
        }
      }
      let delivered = 0;
      while (delivered < max) {
        const env = lanes.pop();
        if (env === undefined) break;
        let id: ExecutionId;
        let kind = "";
        try {
          if (this.#invariants.length !== 0) kind = env.message.kind(env.value);
          id = core.runEvent(env);
        } catch (e) {
          return this.#faulted(e);
        }
        if (core.fault !== undefined) return this.#faulted(undefined);
        this.#settled(id, core.rootTime, "event", env.target, kind);
        delivered++;
      }
      return { ok: true, delivered };
    } finally {
      this.#leave();
    }
  }

  /** Readiness for the host's synchronous driver, without reserving an Event. */
  readiness(): EventReadiness {
    return EventReadiness.make(this.#core.lanes);
  }
}

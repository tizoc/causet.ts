// A real Store under test: a held bus with a chosen session, the shared
// clock, and invariants checked after every root input.

import type { Held, HeldEvent, Sink } from "../bus.ts";
import type { ManualClock } from "../clock.ts";
import type { ActionOf, AnyComponent, Component, DispatchOutcome, Path } from "../component.ts";
import { string as quoted } from "../debug.ts";
import { type DispatchError, problemMessage, type ResolveError } from "../errors.ts";
import type { SessionId, Timestamp } from "../ids.ts";
import type { Message, Payload } from "../message.ts";
import { type Category, causalExecutionId } from "../meta.ts";
import {
  BugLog,
  type BugReport,
  type Execution,
  type Observer,
  type RefusedBy,
} from "../observe.ts";
import { heldBus, type Mount, type Protocol, Registry } from "../protocol.ts";
import { type InvariantCheck, Store } from "../store.ts";
import type { TimerControl } from "../timer.ts";
import type { Group, GroupStep } from "./group.ts";
import { countStep, fail, place, record } from "./run.ts";

/** How many Events a node's worker lane holds once released. */
const workerCapacity = 1024;

const categories: ReadonlyMap<Category, string> = new Map([
  ["action", "Action"],
  ["effect", "Effect"],
  ["event", "Event"],
]);

const refusers: ReadonlyMap<RefusedBy, string> = new Map([
  ["root-guard", "RootGuard"],
  ["guard", "Guard"],
  ["component", "Component"],
  ["absent", "Absent"],
]);

/**
 * Records a node's executions, refusals and inline calls while a generated
 * run is checked for determinism; nothing otherwise. Each line carries the
 * message's printed form, so two runs that send the same kinds with other
 * values differ. The lines are the Rust port's.
 */
function runTrace(node: string): Observer {
  const execution = (e: Execution, payload: Payload): void => {
    record(
      () =>
        `${node} ${categories.get(e.category)} ${e.path} ${e.kind} id ${e.meta.id} time ${e.meta.time} causal ${causalExecutionId(e.meta)} depth ${e.meta.depth}: ${payload.message.debug(payload.value)}`,
    );
  };
  return {
    actionStart: execution,
    effectStart: execution,
    eventStart: execution,
    actionRefused(r, payload) {
      record(
        () =>
          `${node} refused ${r.path} ${r.kind} by ${refusers.get(r.by)} at ${r.time}: ${payload.message.debug(payload.value)}`,
      );
    },
    inlineAction(i, payload) {
      record(
        () =>
          `${node} inline ${i.path} ${i.kind} within ${i.within} at ${i.time}: ${payload.message.debug(payload.value)}`,
      );
    },
  };
}

function dispatchErrorText(e: DispatchError): string {
  switch (e.kind) {
    case "faulted":
      return e.message;
    case "foreignMount":
      return "foreign mount";
    case "foreignBus":
      return "foreign bus";
  }
}

/** What a node starts from. */
export interface NodeOptions<S, Svc> {
  /** The initial State: the root's. */
  readonly state: S;
  /** The Services: the root's. */
  readonly services: Svc;
  /** This run's session. */
  readonly session: SessionId;
  /** The clock the node shares with its scenario and its simulated timers. */
  readonly clock: ManualClock;
}

/** What a node restarts from. */
export interface RestartOptions<S, Svc> {
  /** The State the application chose to keep. */
  readonly state: S;
  /** The new Services. */
  readonly services: Svc;
  /** The new run's session. */
  readonly session: SessionId;
}

interface Publication<S> {
  readonly group: Group<unknown>;
  readonly view: (state: S) => unknown;
}

/**
 * A real Store under test: a held bus with a chosen session, the shared
 * clock, and invariants checked after every root input. Every Event a
 * Service or a test sends is held until the test delivers it. Its methods
 * fail the run, naming the node and the step, when the Store faults, an
 * invariant fails or a bug is reported unexpectedly: a test fails at the
 * step that broke. Its builders (`check`, `publish`, `allowBugs`,
 * `withTimer`) change the node and return it.
 */
export class Node<S, Svc> {
  /** The node's name. */
  readonly name: string;
  /** The Protocol the node runs. */
  readonly protocol: Protocol<S, Svc>;
  readonly #clock: ManualClock;
  #store!: Store<S, Svc>;
  #sink!: Sink;
  #held!: Held;
  #bugs!: BugLog;
  #timers: TimerControl | undefined = undefined;
  readonly #publications: Publication<S>[] = [];
  // Root inputs run so far, to name the step that failed.
  #steps = 0;
  // Bug reports already checked, and whether the test expects them.
  #bugsSeen = 0;
  #allowBugs = false;

  private constructor(name: string, protocol: Protocol<S, Svc>, clock: ManualClock) {
    this.name = name;
    this.protocol = protocol;
    this.#clock = clock;
  }

  /** A node whose root component is `root`. */
  static create<S, Svc, A, E, O>(
    name: string,
    root: Component<S, Svc, A, E, O>,
    options: NodeOptions<S, Svc>,
  ): Node<S, Svc> {
    const registry = new Registry<S, Svc>();
    registry.root(root);
    const r = registry.freeze();
    if (!r.ok) throw new Error(`node ${name}: ${r.problems.map(problemMessage).join("; ")}`);
    return Node.ofProtocol(name, r.protocol, options);
  }

  /** A node running `protocol`, for an application that builds its own, or shares one between nodes. */
  static ofProtocol<S, Svc>(
    name: string,
    protocol: Protocol<S, Svc>,
    options: NodeOptions<S, Svc>,
  ): Node<S, Svc> {
    const node = new Node(name, protocol, options.clock);
    node.#open(options.state, options.services, options.session);
    return node;
  }

  #open(state: S, services: Svc, session: SessionId): void {
    const { sink, inbox, held } = heldBus(this.protocol, { workerCapacity, session });
    const r = Store.create(this.protocol, { state, services, inbox, clock: this.#clock });
    if (!r.ok) throw new Error(`node ${this.name}: ${dispatchErrorText(r.error)}`);
    this.#bugs = new BugLog();
    r.store.addObserver(this.#bugs);
    r.store.addObserver(runTrace(this.name));
    this.#store = r.store;
    this.#sink = sink;
    this.#held = held;
    this.#bugsSeen = 0;
  }

  /** Bug reports (`bugCondition`) are expected: they no longer fail the node, and the test reads them with `bugReports`. */
  allowBugs(): this {
    this.#allowBugs = true;
    return this;
  }

  /** The bug reports this Store made, in order. */
  get bugReports(): readonly BugReport[] {
    return this.#bugs.reports;
  }

  /** The node's simulated timer, so a scenario fires it as time passes. */
  withTimer(control: TimerControl): this {
    this.#timers = control;
    return this;
  }

  /**
   * An invariant: a read-only function of State that says what is wrong,
   * if anything, registered on the Store. It is checked at once on the
   * current State, which validates a fixture, then after every root input;
   * a violation, or a throw of the check, fails the node whatever
   * `allowBugs` says. The Store's other bug reports fail it too, unless
   * `allowBugs`.
   */
  check(name: string, check: (state: S) => string | undefined): this {
    return this.checkWith(name, (state) => check(state));
  }

  /** `check`, with memory and the step it runs at: `added`, `restored` after `restart`, or the root input that `settled`. */
  checkWith(name: string, check: InvariantCheck<S>): this {
    this.#store.addInvariant(name, check);
    this.#assertReports(this.#steps === 0 ? "before any root input" : "when the check was added");
    return this;
  }

  /**
   * Publishes a view of this node's State into `group` under the node's
   * name: made now, then after each of the node's root inputs, for the
   * group's checks to read.
   */
  publish<V>(group: Group<V>, view: (state: S) => V): this {
    group.join(this.name, view(this.#store.state));
    this.#publications.push({ group: group as Group<unknown>, view });
    return this;
  }

  /** The Store's State. */
  get state(): S {
    return this.#store.state;
  }

  /** The Store, for what this harness does not wrap. */
  get store(): Store<S, Svc> {
    return this.#store;
  }

  /** The bus's sending side, for the application's world to send through. */
  get sink(): Sink {
    return this.#sink;
  }

  /** This run's session. */
  get session(): SessionId {
    return this.#store.session;
  }

  /** The mount at `path`; throws, naming the node, when there is none. */
  mount<C extends AnyComponent>(path: Path<C>): Mount<C> {
    try {
      return this.protocol.resolveOrThrow(path);
    } catch (e) {
      throw new Error(`node ${this.name}: ${(e as Error).message}`);
    }
  }

  /** The mount at `path`, or why there is none. */
  tryMount<C extends AnyComponent>(
    path: Path<C>,
  ):
    | { readonly ok: true; readonly mount: Mount<C> }
    | { readonly ok: false; readonly error: ResolveError } {
    return this.protocol.resolve(path);
  }

  /** Dispatches an Action as a root input, then checks the invariants. */
  dispatch<C extends AnyComponent>(mount: Mount<C>, action: ActionOf<C>): DispatchOutcome {
    countStep(this.name);
    const r = this.#store.dispatchTo(mount, action);
    this.#steps++;
    if (!r.ok) return this.#fault(r.error);
    if (r.outcome === "executed") {
      this.#settled();
    } else {
      // Nothing ran, and nothing settled: the reports of its admission
      // still count, but its groups are not told.
      this.#assertReports(`after root input ${this.#steps}`);
    }
    return r.outcome;
  }

  /** The Events held for this node, in send order. */
  held(): HeldEvent[] {
    return this.#held.list();
  }

  /** The held Event `id`, if it is held and of the type `message` describes. */
  inspect<Ev>(id: number, message: Message<Ev>): Ev | undefined {
    return this.#held.inspect(id, message);
  }

  /**
   * Delivers the held Event `id`: releases it, then runs every released
   * Event as a root input, checking the invariants after each.
   */
  deliver(id: number): void {
    const r = this.#held.release(id);
    if (!r.ok) throw new Error(`node ${this.name}: cannot release held Event ${id}: ${r.error}`);
    this.#drain();
  }

  /**
   * Delivers the held Event the bus would run next if nothing were held
   * (`nextInQueueOrder`), and returns it.
   */
  deliverNext(): HeldEvent | undefined {
    const held = this.held();
    const i = nextInQueueOrder(held);
    if (i === undefined) return undefined;
    const event = held[i] as HeldEvent;
    this.deliver(event.id);
    return event;
  }

  /**
   * Delivers the first held Event of the type `message` describes for
   * which `select` is true. Returns whether there was one.
   */
  deliverWhere<Ev>(message: Message<Ev>, select: (event: Ev) => boolean): boolean {
    for (const e of this.held()) {
      const ev = this.#held.inspect(e.id, message);
      if (ev !== undefined && select(ev)) {
        this.deliver(e.id);
        return true;
      }
    }
    return false;
  }

  /** Drops the held Event `id`, as a lost message; `false` when it is not held. */
  discard(id: number): boolean {
    return this.#held.discard(id);
  }

  /** Fires the node's simulated timers that are due on the shared clock; their Events are held like any other. */
  fireTimers(): number {
    return this.#timers?.fireDue() ?? 0;
  }

  /** The node's earliest timer deadline, if it has a simulated timer. */
  nextDeadline(): Timestamp | undefined {
    return this.#timers?.nextDeadline();
  }

  /**
   * The node is gone: its Store closes (anything addressed to it is
   * refused), and its views leave their groups, without running checks.
   */
  close(): void {
    this.#store.close();
    for (const p of this.#publications) p.group.leave(this.name);
    this.#publications.length = 0;
  }

  /**
   * The node restarted: its Store, bus, held Events and timers are gone
   * (anything addressed to them is refused), and a new Store starts from
   * `state`, the State the application chose to keep, with a new
   * `session`. The protocol, the clock, the invariants with their memory
   * and the node's place in its groups stay: the invariants run first on
   * the restored State (`restored`), then the groups' checks
   * (`restarted`). Give the new Services' simulated timer with `withTimer`.
   * What survives a restart is the application's policy.
   */
  restart(options: RestartOptions<S, Svc>): this {
    const invariants = this.#store.takeInvariants();
    this.#store.close();
    this.#open(options.state, options.services, options.session);
    this.#timers = undefined;
    this.#store.restoreInvariants(invariants);
    this.#assertReports("on restart");
    this.#refreshGroups({ step: "restarted", node: this.name });
    return this;
  }

  #drain(): void {
    for (;;) {
      const r = this.#store.drainEvents(1);
      if (!r.ok) {
        this.#steps++;
        this.#fault(r.error);
      }
      if (r.delivered === 0) return;
      countStep(this.name);
      this.#steps++;
      this.#settled();
    }
  }

  // Fails on a Store fault, keyed by where the error that faulted it was thrown.
  #fault(e: DispatchError): never {
    const message = dispatchErrorText(e);
    return fail(
      `node ${this.name}: fault at ${place(this.#store.faultLocation, message)}`,
      `node ${this.name}, root input ${this.#steps}: the Store faulted: ${message}`,
    );
  }

  // A root input settled: the node's reports, then its groups.
  #settled(): void {
    this.#assertReports(`after root input ${this.#steps}`);
    this.#refreshGroups({ step: "settled", node: this.name });
  }

  // Fails on the first report not seen yet that fails the node: any
  // invariant's, and any other unless `allowBugs`.
  #assertReports(when: string): void {
    const reports = this.#bugs.reports;
    const from = this.#bugsSeen;
    this.#bugsSeen = reports.length;
    for (let i = from; i < reports.length; i++) {
      const r = reports[i] as BugReport;
      const phase = r.place?.phase;
      if (phase?.kind === "invariant") {
        fail(
          `node ${this.name}: invariant ${quoted(phase.name)}`,
          `node ${this.name}, ${when}: invariant ${quoted(phase.name)}: ${r.message}`,
        );
      }
      if (phase?.kind === "invariantPanic") {
        fail(
          `node ${this.name}: invariant ${quoted(phase.name)} panicked`,
          `node ${this.name}, ${when}: invariant ${quoted(phase.name)}: ${r.message}`,
        );
      }
      if (!this.#allowBugs) {
        const at = `${r.file}:${r.line}`;
        fail(
          `node ${this.name}: bug report at ${at}`,
          `node ${this.name}, ${when}: unexpected bug report at ${at}: ${r.message}`,
        );
      }
    }
  }

  // Refreshes every view this node publishes, then runs each of its
  // groups' checks once.
  #refreshGroups(step: GroupStep): void {
    if (this.#publications.length === 0) return;
    const state = this.#store.state;
    for (const p of this.#publications) p.group.update(this.name, p.view(state));
    const groups = new Set<Group<unknown>>();
    for (const p of this.#publications) groups.add(p.group);
    for (const group of groups) group.run(step);
  }
}

/**
 * Which of one bus's held Events (as `Node.held` lists them, in send order)
 * its lanes would run next had none been held: the drain takes the Store
 * lane before the worker lane, and each lane holds the Events sent to its
 * head newest first, then the others oldest first. Delivering Events one at
 * a time in this order, each with the lanes empty, runs them as production
 * would. `undefined` when none is held.
 */
export function nextInQueueOrder(held: readonly HeldEvent[]): number | undefined {
  const nextIn = (lane: HeldEvent["lane"]): number | undefined => {
    for (let i = held.length - 1; i >= 0; i--) {
      const e = held[i] as HeldEvent;
      if (e.lane === lane && e.front) return i;
    }
    const i = held.findIndex((e) => e.lane === lane && !e.front);
    return i === -1 ? undefined : i;
  };
  return nextIn("store") ?? nextIn("worker");
}

// The Event bus: how Services and other code outside the Store reach it.
//
// It has two lanes. JavaScript runs one thread, so the lanes are told apart
// by when a send happens, not by which thread makes it:
//
// - a send made while the Store runs a root input (an Effect handler
//   answering at once, a simulated Service) goes to the Store lane, which
//   is unbounded, as a send from the Store's thread does in the other ports;
// - a send made at any other time (a promise's continuation, an I/O or
//   timer callback, a message relayed from a worker) goes to the worker
//   lane, which holds at most the bus's worker capacity, its head included.
//
// A front send goes to the head of its lane; each lane runs its front
// sends, newest first, before the rest, oldest first. The Store drains the
// Store lane's head, the Store lane, the worker lane's head, then the worker
// lane. Once the Store is closed or faulted, every send fails with `closed`.

import type { AnyComponent } from "./component.ts";
import type { ExecutionId, InstanceId, SessionId } from "./ids.ts";
import type { Message } from "./message.ts";
import type { Mount } from "./protocol.ts";
import { Queue } from "./queue.ts";

/** A mount as the bus sees it. */
export interface BusMount {
  readonly path: string;
  readonly instance: InstanceId;
  /** The Event types this mount adapts. */
  readonly events: ReadonlyMap<Message<unknown>, unknown>;
}

/** A Protocol as the bus sees it. */
export interface BusProtocol {
  readonly id: number;
  readonly mounts: readonly BusMount[];
}

/** An Event on its way to the Store. */
export interface Envelope {
  readonly session: SessionId;
  readonly target: number;
  readonly message: Message<unknown>;
  readonly value: unknown;
  /** The Effect it answers; `undefined` for an input sent to a mount directly. */
  readonly answers: ExecutionId | undefined;
}

/** The lane an Event waits in. */
export type Lane = "store" | "worker";

interface HeldEntry {
  readonly id: number;
  readonly lane: Lane;
  readonly front: boolean;
  readonly envelope: Envelope;
}

interface WaitingSender {
  readonly envelope: Envelope;
  readonly settle: (outcome: SendOutcome) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

// Where a send goes: the back of its lane, the head of its lane, or the back
// of the worker lane whenever it is made.
const back = 0;
const front = 1;
const asWorker = 2;
type Place = typeof back | typeof front | typeof asWorker;

type SendOutcome = "sent" | "full" | "closed";

/** The bus's state, shared by its sink, the replies made from it and its Store. */
export class Lanes {
  /** Whether the Store is running a root input: its sends take the Store lane. */
  running = false;
  readonly storeFront: Envelope[] = [];
  readonly store = new Queue<Envelope>();
  readonly workerFront: Envelope[] = [];
  readonly worker = new Queue<Envelope>();
  readonly workerCapacity: number;
  closed = false;
  rejectedFull = 0;
  readonly held: Map<number, HeldEntry> | undefined;
  nextHeld = 0;
  readonly #senders = new Queue<WaitingSender>();
  #notifier: (() => void) | undefined;

  constructor(workerCapacity: number, held: boolean) {
    this.workerCapacity = workerCapacity;
    this.held = held ? new Map() : undefined;
  }

  /** The Events waiting in the worker lane, its head included: what its capacity bounds. */
  workerLength(): number {
    return this.workerFront.length + this.worker.length;
  }

  /** The Events waiting in the Store lane. */
  storeLength(): number {
    return this.storeFront.length + this.store.length;
  }

  // A notification only signals the host's driver. What it throws is
  // ignored: it cannot undo accepted input or fault the Store. A promise it
  // returns, such as a turn it scheduled, is the host's own work, left
  // alone: its rejection reaches the host as any other would.
  #notify(notify: (() => void) | undefined): void {
    if (notify === undefined) return;
    try {
      notify();
    } catch {
      // Ignored, as above.
    }
  }

  /** Installs the one persistent host wake target, checking readiness too. */
  subscribe(notify: () => void): ReadinessSubscribeResult {
    if (this.#notifier !== undefined) return { ok: false, error: "alreadySubscribed" };
    let active = !this.closed;
    if (active) this.#notifier = notify;
    const subscription: ReadinessSubscription = {
      cancel: () => {
        if (!active) return;
        active = false;
        this.#notifier = undefined;
      },
    };
    if (this.closed || this.hasEvents()) this.#notify(notify);
    return { ok: true, subscription };
  }

  /** Puts an Event into a lane, at its head or its back, and wakes a driver waiting for one. */
  enqueue(env: Envelope, lane: Lane, atFront: boolean): void {
    const wasEmpty = !this.hasEvents();
    if (lane === "store") {
      if (atFront) this.storeFront.push(env);
      else this.store.push(env);
    } else if (atFront) {
      this.workerFront.push(env);
    } else {
      this.worker.push(env);
    }
    if (wasEmpty) this.#notify(this.#notifier);
  }

  send(env: Envelope, place: Place): SendOutcome {
    if (this.closed) return "closed";
    const lane: Lane = this.running && place !== asWorker ? "store" : "worker";
    if (this.held !== undefined) {
      const id = this.nextHeld++;
      this.held.set(id, { id, lane, front: place === front, envelope: env });
      return "sent";
    }
    if (lane === "store" || this.workerLength() < this.workerCapacity) {
      this.enqueue(env, lane, place === front);
      return "sent";
    }
    this.rejectedFull++;
    return "full";
  }

  /** Sends to the back of its lane, waiting up to `timeout` ms for room in a full worker lane. */
  sendTimeout(env: Envelope, timeout: number): Promise<SendOutcome> {
    if (this.closed) return Promise.resolve("closed");
    const lane: Lane = this.running ? "store" : "worker";
    if (
      this.held !== undefined ||
      lane === "store" ||
      (this.#senders.length === 0 && this.workerLength() < this.workerCapacity)
    ) {
      return Promise.resolve(this.send(env, back));
    }
    return new Promise((resolve) => {
      const sender: WaitingSender = { envelope: env, settle: resolve, timer: undefined };
      sender.timer = setTimeout(() => {
        // Gives up: taken out of the queue of waiting senders, it counts as
        // one send refused for room.
        sender.timer = undefined;
        this.#removeSender(sender);
        this.rejectedFull++;
        resolve("full");
      }, timeout);
      this.#senders.push(sender);
    });
  }

  #removeSender(sender: WaitingSender): void {
    const kept = new Queue<WaitingSender>();
    for (let s = this.#senders.shift(); s !== undefined; s = this.#senders.shift()) {
      if (s !== sender) kept.push(s);
    }
    for (let s = kept.shift(); s !== undefined; s = kept.shift()) this.#senders.push(s);
  }

  // Lets waiting senders in, oldest first, while the worker lane has room.
  #admitSenders(): void {
    while (this.#senders.length !== 0 && this.workerLength() < this.workerCapacity) {
      const sender = this.#senders.shift() as WaitingSender;
      if (sender.timer !== undefined) clearTimeout(sender.timer);
      this.enqueue(sender.envelope, "worker", false);
      sender.settle("sent");
    }
  }

  /** The next Event to drain: the Store lane's head, the Store lane, the worker lane's head, the worker lane. */
  pop(): Envelope | undefined {
    if (this.storeFront.length !== 0) return this.storeFront.pop();
    if (this.store.length !== 0) return this.store.shift();
    let env: Envelope | undefined;
    if (this.workerFront.length !== 0) env = this.workerFront.pop();
    else env = this.worker.shift();
    if (env !== undefined && this.#senders.length !== 0) this.#admitSenders();
    return env;
  }

  /** Whether an Event waits in a lane. */
  hasEvents(): boolean {
    return this.storeLength() + this.workerLength() !== 0;
  }

  /**
   * Closes the bus: queued and held Events are discarded, waiting senders
   * give up with `closed`, and later sends fail with `closed`.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const notify = this.#notifier;
    this.#notifier = undefined;
    this.running = false;
    this.storeFront.length = 0;
    this.store.clear();
    this.workerFront.length = 0;
    this.worker.clear();
    this.held?.clear();
    for (let s = this.#senders.shift(); s !== undefined; s = this.#senders.shift()) {
      if (s.timer !== undefined) clearTimeout(s.timer);
      s.settle("closed");
    }
    this.#notify(notify);
  }
}

/**
 * What `current()` reports of a bus that is not open and empty: Events to
 * deliver, or closure. Checking never consumes an Event.
 */
export type EventAvailability = "events" | "closed";

/** A persistent driver registration; cancellation releases its callback. */
export interface ReadinessSubscription {
  /** Idempotent. An already-issued notification may still run. */
  readonly cancel: () => void;
}

/** Whether the bus accepted its one driver notification registration. */
export type ReadinessSubscribeResult =
  | { readonly ok: true; readonly subscription: ReadinessSubscription }
  | { readonly ok: false; readonly error: "alreadySubscribed" };

/**
 * Synchronous, level-triggered readiness, available from the inbox or Store.
 * Checking or receiving a notification never consumes input or runs the Store.
 * Held Events become ready only when released into a lane.
 */
export class EventReadiness {
  readonly #lanes: Lanes;

  /** @internal Obtain from `inbox.readiness()` or `store.readiness()`. */
  static make(lanes: Lanes): EventReadiness {
    return new EventReadiness(lanes);
  }

  private constructor(lanes: Lanes) {
    this.#lanes = lanes;
  }

  /** Current readiness, or `undefined` for an open, empty bus. */
  current(): EventAvailability | undefined {
    if (this.#lanes.closed) return "closed";
    return this.#lanes.hasEvents() ? "events" : undefined;
  }

  /**
   * Installs the bus's one persistent driver wake target. Notifies immediately
   * if already ready, on an empty-to-nonempty transition, and on closure.
   * Bursts coalesce. The callback only schedules the host's driver, which
   * rechecks readiness and drains bounded batches later; it must not run the
   * Store inline. Notification exceptions are isolated. A closed bus notifies
   * immediately and retains no callback.
   */
  subscribe(notify: () => void): ReadinessSubscribeResult {
    return this.#lanes.subscribe(notify);
  }
}

/** Why an Event was not sent. Every failed send hands its Event back. */
export type SendError<Ev> =
  /** The worker lane is at its capacity. */
  | { readonly kind: "full"; readonly event: Ev }
  /** The Store is gone: closed, or faulted. */
  | { readonly kind: "closed"; readonly event: Ev }
  /** The mount belongs to another Protocol than the bus. */
  | { readonly kind: "wrongProtocol"; readonly event: Ev }
  /** The mount does not adapt this Event type. */
  | { readonly kind: "unregistered"; readonly event: Ev };

/** What a send did. */
export type SendResult<Ev> =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: SendError<Ev> };

const sentResult: { readonly ok: true } = Object.freeze({ ok: true });

function result<Ev>(outcome: SendOutcome, event: Ev): SendResult<Ev> {
  return outcome === "sent" ? sentResult : { ok: false, error: { kind: outcome, event } };
}

/**
 * A typed reply route for the Effect that made it: a Service keeps it and
 * sends its answer through it, now or later. The Event goes to the adapter
 * of the mount whose Effect made the reply.
 */
export class Reply<Ev> {
  readonly #lanes: Lanes;
  readonly #message: Message<Ev>;
  readonly #target: number;
  /** The mount the answer goes to. */
  readonly instance: InstanceId;
  /** The Effect it answers. */
  readonly answers: ExecutionId;
  /** The Store run it belongs to. */
  readonly session: SessionId;

  /** @internal Made by `EffectCtx.reply` and `Sink.replyFor`. */
  static make<Ev>(
    lanes: Lanes,
    session: SessionId,
    message: Message<Ev>,
    target: number,
    instance: InstanceId,
    answers: ExecutionId,
  ): Reply<Ev> {
    return new Reply(lanes, session, message, target, instance, answers);
  }

  private constructor(
    lanes: Lanes,
    session: SessionId,
    message: Message<Ev>,
    target: number,
    instance: InstanceId,
    answers: ExecutionId,
  ) {
    this.#lanes = lanes;
    this.session = session;
    this.#message = message;
    this.#target = target;
    this.instance = instance;
    this.answers = answers;
  }

  #envelope(ev: Ev): Envelope {
    return {
      session: this.session,
      target: this.#target,
      message: this.#message as Message<unknown>,
      value: ev,
      answers: this.answers,
    };
  }

  /**
   * Sends now: during the Store's run to the Store lane, else to the
   * worker lane, refused with `full` when that is at capacity.
   */
  trySend(ev: Ev): SendResult<Ev> {
    return result(this.#lanes.send(this.#envelope(ev), back), ev);
  }

  /** As a send from outside the Store's run, whenever it is made: to the worker lane. */
  trySendAsWorker(ev: Ev): SendResult<Ev> {
    return result(this.#lanes.send(this.#envelope(ev), asWorker), ev);
  }

  /**
   * To the head of its lane: during the Store's run the Store lane's,
   * delivered before everything waiting; at any other time the worker
   * lane's, delivered before the rest of that lane, and refused with `full`
   * when it is at capacity, never waiting.
   */
  sendFront(ev: Ev): SendResult<Ev> {
    return result(this.#lanes.send(this.#envelope(ev), front), ev);
  }

  /**
   * Sends, waiting up to `timeout` milliseconds for room on a full worker
   * lane: the promise settles as soon as a drain makes room, the Store
   * closes, or the time is up.
   */
  async sendTimeout(ev: Ev, timeout: number): Promise<SendResult<Ev>> {
    return result(await this.#lanes.sendTimeout(this.#envelope(ev), timeout), ev);
  }
}

/**
 * The sending side of a Store's bus, for input that answers no Effect, such
 * as a message from the network: it sends to a mount directly.
 */
export class Sink {
  readonly #lanes: Lanes;
  readonly #protocol: BusProtocol;
  /** The Store run it sends into. */
  readonly session: SessionId;

  /** @internal Made by `eventBus`, `heldBus` and `Store.sink`. */
  static make(lanes: Lanes, protocol: BusProtocol, session: SessionId): Sink {
    return new Sink(lanes, protocol, session);
  }

  private constructor(lanes: Lanes, protocol: BusProtocol, session: SessionId) {
    this.#lanes = lanes;
    this.#protocol = protocol;
    this.session = session;
  }

  /** @internal The bus's state, for the Store that takes it. */
  get lanes(): Lanes {
    return this.#lanes;
  }

  /** @internal The Protocol the bus was made for. */
  get protocol(): BusProtocol {
    return this.#protocol;
  }

  #registered(mount: Mount<AnyComponent>, message: Message<unknown>): boolean {
    return (this.#protocol.mounts[mount.index] as BusMount).events.has(message);
  }

  #check<Ev>(mount: Mount<AnyComponent>, message: Message<Ev>, ev: Ev): SendResult<Ev> | undefined {
    if (mount.protocolId !== this.#protocol.id) {
      return { ok: false, error: { kind: "wrongProtocol", event: ev } };
    }
    if (!this.#registered(mount, message as Message<unknown>)) {
      return { ok: false, error: { kind: "unregistered", event: ev } };
    }
    return undefined;
  }

  #envelope<Ev>(mount: Mount<AnyComponent>, message: Message<Ev>, ev: Ev): Envelope {
    return {
      session: this.session,
      target: mount.index,
      message: message as Message<unknown>,
      value: ev,
      answers: undefined,
    };
  }

  /**
   * Sends `ev`, of the Event type `message` describes, to `mount`: during
   * the Store's run to the Store lane, else to the worker lane.
   */
  trySendTo<Ev>(mount: Mount<AnyComponent>, message: Message<Ev>, ev: Ev): SendResult<Ev> {
    return (
      this.#check(mount, message, ev) ??
      result(this.#lanes.send(this.#envelope(mount, message, ev), back), ev)
    );
  }

  /** `trySendTo` to the worker lane, whenever it is made. */
  trySendToAsWorker<Ev>(mount: Mount<AnyComponent>, message: Message<Ev>, ev: Ev): SendResult<Ev> {
    return (
      this.#check(mount, message, ev) ??
      result(this.#lanes.send(this.#envelope(mount, message, ev), asWorker), ev)
    );
  }

  /** `trySendTo`, waiting up to `timeout` milliseconds for room on a full worker lane. */
  async sendTimeoutTo<Ev>(
    mount: Mount<AnyComponent>,
    message: Message<Ev>,
    ev: Ev,
    timeout: number,
  ): Promise<SendResult<Ev>> {
    const refused = this.#check(mount, message, ev);
    if (refused !== undefined) return refused;
    return result(await this.#lanes.sendTimeout(this.#envelope(mount, message, ev), timeout), ev);
  }

  /**
   * A reply route to `mount` as if made by the Effect `answers`;
   * `undefined` when the mount is of another Protocol or does not adapt
   * `message`. For tests and simulated Services.
   */
  replyFor<Ev>(
    mount: Mount<AnyComponent>,
    message: Message<Ev>,
    answers: ExecutionId,
  ): Reply<Ev> | undefined {
    if (mount.protocolId !== this.#protocol.id) return undefined;
    if (!this.#registered(mount, message as Message<unknown>)) return undefined;
    const def = this.#protocol.mounts[mount.index] as BusMount;
    return Reply.make(this.#lanes, this.session, message, mount.index, def.instance, answers);
  }
}

/** The receiving side of a bus, given to the one Store that drains it. */
export class Inbox {
  /** @internal */
  readonly sink: Sink;
  /** @internal Set as a Store takes it. */
  claimed = false;

  /** @internal */
  static make(sink: Sink): Inbox {
    return new Inbox(sink);
  }

  private constructor(sink: Sink) {
    this.sink = sink;
  }

  /** Readiness the host can keep after giving this inbox to a Store. */
  readiness(): EventReadiness {
    return EventReadiness.make(this.sink.lanes);
  }
}

/** An Event a held bus is holding, as a test sees it. */
export interface HeldEvent {
  readonly id: number;
  readonly path: string;
  readonly instance: InstanceId;
  /** Its Event type's name. */
  readonly event: string;
  readonly kind: string;
  readonly answers: ExecutionId | undefined;
  readonly session: SessionId;
  readonly lane: Lane;
  /** Sent to the head of its lane. */
  readonly front: boolean;
}

/** Why a held Event was not released. */
export type ReleaseError = "notHeld" | "full" | "closed";

/** What a release did. */
export type ReleaseResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ReleaseError };

/**
 * A held bus's control: every Event sent to it waits here, never failing for
 * room, until the test releases it into its lane or discards it.
 */
export class Held {
  readonly #lanes: Lanes;
  readonly #protocol: BusProtocol;

  /** @internal */
  static make(lanes: Lanes, protocol: BusProtocol): Held {
    return new Held(lanes, protocol);
  }

  private constructor(lanes: Lanes, protocol: BusProtocol) {
    this.#lanes = lanes;
    this.#protocol = protocol;
  }

  #entries(): Map<number, HeldEntry> {
    return this.#lanes.held as Map<number, HeldEntry>;
  }

  /** The Events held, in the order they were sent. */
  list(): HeldEvent[] {
    const out: HeldEvent[] = [];
    for (const e of this.#entries().values()) {
      const env = e.envelope;
      const def = this.#protocol.mounts[env.target] as BusMount;
      out.push({
        id: e.id,
        path: def.path,
        instance: def.instance,
        event: env.message.name,
        kind: env.message.kind(env.value),
        answers: env.answers,
        session: env.session,
        lane: e.lane,
        front: e.front,
      });
    }
    return out;
  }

  /** How many are held. */
  get length(): number {
    return this.#entries().size;
  }

  /** Whether none is. */
  isEmpty(): boolean {
    return this.#entries().size === 0;
  }

  /** The held Event `id`, if it is of the type `message` describes. */
  inspect<Ev>(id: number, message: Message<Ev>): Ev | undefined {
    const e = this.#entries().get(id);
    if (e === undefined || e.envelope.message !== message) return undefined;
    return e.envelope.value as Ev;
  }

  /**
   * Moves the held Event into its lane, where the Store drains it; refused
   * with `full` when that is the worker lane and it is at capacity.
   */
  release(id: number): ReleaseResult {
    const lanes = this.#lanes;
    if (lanes.closed) return { ok: false, error: "closed" };
    const e = this.#entries().get(id);
    if (e === undefined) return { ok: false, error: "notHeld" };
    if (e.lane === "worker" && lanes.workerLength() >= lanes.workerCapacity) {
      return { ok: false, error: "full" };
    }
    this.#entries().delete(id);
    lanes.enqueue(e.envelope, e.lane, e.front);
    return sentResult;
  }

  /** Drops it; `false` when it is not held. */
  discard(id: number): boolean {
    return this.#entries().delete(id);
  }
}

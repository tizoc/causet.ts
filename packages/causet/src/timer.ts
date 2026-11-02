// The timer Service. A handler asks for a `TimerFired` Event after a delay;
// it arrives through the bus like any reply. A real timer keeps its own
// monotonic clock and fires from a `setTimeout` callback, outside the
// Store's run, so its Events take the worker lane; reducers only ever see
// the Event. A simulated timer keeps the same API on a manual clock, and
// fires when its control tells it to.

import type { Reply } from "./bus.ts";
import type { Clock, ManualClock } from "./clock.ts";
import type { RequestId, Timestamp } from "./ids.ts";
import { type Message, message } from "./message.ts";
import { Heap } from "./queue.ts";

/**
 * A timer's deadline passed. `request` is whatever the reducer pinned it
 * to; a reply for a request no longer pending is stale and ignored, which
 * is how a timeout is cancelled.
 */
export interface TimerFired {
  readonly kind: "causet.timer_fired";
  readonly request: RequestId;
}

/** The timer's Event type, `causet.timer_fired`, logged at `trace`. */
export const timerFired: Message<TimerFired> = message<TimerFired>("causet.timer_fired", {
  level: "trace",
});

interface Armed {
  readonly at: number;
  readonly seq: number;
  readonly reply: Reply<TimerFired>;
  readonly request: RequestId;
}

// Timers in deadline order, the first set first at equal deadlines.
function earlier(a: Armed, b: Armed): boolean {
  return a.at < b.at || (a.at === b.at && a.seq < b.seq);
}

/** How long a real timer waits for room on a full worker lane before trying again, in ms. */
const roomWait = 10;

/**
 * The longest `setTimeout` waits, in ms (about 24.8 days): a longer delay
 * overflows to 1 ms. A deadline further off is reached in waits of at most
 * this, each wake finding it not yet due and arming the next.
 */
const longestWait = 2 ** 31 - 1;

/**
 * The timer Service. `Timer.create()` makes a real one; `Timer.driven`
 * one on an injected clock, with its control. `Timer.simulated` uses that
 * mechanism with a manual clock.
 */
export class Timer {
  readonly #queue = new Heap<Armed>(earlier);
  readonly #drivenClock: Clock | undefined;
  #next = 0;
  #stopped = false;
  #handle: ReturnType<typeof setTimeout> | undefined = undefined;
  #armedFor = Number.POSITIVE_INFINITY;
  #firing = false;

  private constructor(clock: Clock | undefined) {
    this.#drivenClock = clock;
  }

  /** A real timer: deadlines on the monotonic clock, fired from `setTimeout`. */
  static create(): Timer {
    return new Timer(undefined);
  }

  /**
   * A timer on `clock`, which the Stores of a simulation share, and its
   * control: timers fire only when the control fires them, once the clock
   * has reached their deadline.
   */
  static simulated(clock: ManualClock): { readonly timer: Timer; readonly control: TimerControl } {
    return Timer.driven(clock);
  }

  /**
   * A timer on any clock, with no `setTimeout` of its own. The host arranges
   * a wakeup for `control.nextDeadline()` and calls `control.fireDue()`.
   * Recheck the deadline after root inputs that may have armed an earlier one.
   * Deadlines are in nanoseconds on `clock`: a host waiting with `setTimeout`
   * waits `(deadline - clock.now()) / 1e6` ms, at most 2^31 - 1 (about 24.8
   * days), since a longer delay overflows to 1 ms; on waking early it finds
   * nothing due and arms the next wait.
   */
  static driven(clock: Clock): { readonly timer: Timer; readonly control: TimerControl } {
    const timer = new Timer(clock);
    return { timer, control: TimerControl.make(timer) };
  }

  #now(): number {
    return this.#drivenClock === undefined
      ? performance.now() * 1_000_000
      : this.#drivenClock.now();
  }

  /**
   * Sends `TimerFired { request }` through `reply` once `delay` nanoseconds
   * have passed. Timers due at the same instant fire in the order they were
   * set. It never blocks; after `stop` it sets nothing.
   */
  after(delay: number, reply: Reply<TimerFired>, request: RequestId): void {
    if (this.#stopped) return;
    this.#queue.push({ at: this.#now() + delay, seq: this.#next++, reply, request });
    if (this.#drivenClock === undefined && !this.#firing) this.#arm();
  }

  /**
   * Stops the timer: its pending timers are dropped, and a real one's
   * `setTimeout` is cleared, so it keeps nothing alive. Stopping again does
   * nothing; after it, `after` sets nothing.
   */
  stop(): void {
    this.#stopped = true;
    this.#queue.clear();
    if (this.#handle !== undefined) clearTimeout(this.#handle);
    this.#handle = undefined;
  }

  // Arms one `setTimeout` for the earliest deadline, replacing a later one.
  #arm(): void {
    const first = this.#queue.peek();
    if (first === undefined) return;
    if (this.#handle !== undefined && this.#armedFor <= first.at) return;
    if (this.#handle !== undefined) clearTimeout(this.#handle);
    this.#armedFor = first.at;
    const wait = Math.min(longestWait, Math.max(0, (first.at - this.#now()) / 1_000_000));
    this.#handle = setTimeout(() => {
      this.#handle = undefined;
      this.#armedFor = Number.POSITIVE_INFINITY;
      void this.#fire();
    }, wait);
  }

  // Fires what is due, in deadline order. A timer whose worker lane is full
  // waits for room, 10 ms at a time, each wait that finds none counted as a
  // refused send, and holds back the timers due after it, until the timer
  // stops. A closed bus means the Store is gone.
  async #fire(): Promise<void> {
    this.#firing = true;
    try {
      for (;;) {
        if (this.#stopped) return;
        const first = this.#queue.peek();
        if (first === undefined || first.at > this.#now()) break;
        this.#queue.pop();
        const fired: TimerFired = { kind: "causet.timer_fired", request: first.request };
        let r = first.reply.trySend(fired);
        while (!r.ok && r.error.kind === "full" && !this.#stopped) {
          r = await first.reply.sendTimeout(fired, roomWait);
        }
      }
    } finally {
      this.#firing = false;
    }
    if (!this.#stopped) this.#arm();
  }

  /** @internal For the control. */
  fireDue(): number {
    let count = 0;
    for (;;) {
      const first = this.#queue.peek();
      if (first === undefined || first.at > this.#now()) return count;
      this.#queue.pop();
      const r = first.reply.trySendAsWorker({ kind: "causet.timer_fired", request: first.request });
      if (!r.ok && r.error.kind === "full") {
        this.#queue.push(first);
        return count;
      }
      count++;
    }
  }

  /** @internal For the control. */
  get nextDeadline(): Timestamp | undefined {
    return this.#queue.peek()?.at;
  }

  /** @internal For the control. */
  get pending(): number {
    return this.#queue.length;
  }
}

/** A simulated or host-driven timer's control. */
export class TimerControl {
  readonly #timer: Timer;

  /** @internal Made by `Timer.simulated` or `Timer.driven`. */
  static make(timer: Timer): TimerControl {
    return new TimerControl(timer);
  }

  private constructor(timer: Timer) {
    this.#timer = timer;
  }

  /** The earliest deadline set and not yet fired. */
  nextDeadline(): Timestamp | undefined {
    return this.#timer.nextDeadline;
  }

  /** How many timers are set and not yet fired. */
  pending(): number {
    return this.#timer.pending;
  }

  /**
   * Fires every timer whose deadline the clock has reached, in deadline
   * order, by sending into the worker lane. A timer whose lane is full
   * stays set, and so do the ones after it. Returns how many fired.
   */
  fireDue(): number {
    return this.#timer.fireDue();
  }
}

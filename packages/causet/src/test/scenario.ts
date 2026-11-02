// Scenarios: several nodes driven on one virtual clock, with the world
// outside their Stores, and what that world has in flight.

import type { HeldEvent } from "../bus.ts";
import { ManualClock } from "../clock.ts";
import { debugCustom, debugValue } from "../debug.ts";
import { checkSynchronous } from "../errors.ts";
import type { Timestamp } from "../ids.ts";
import { Heap } from "../queue.ts";
import { nextInQueueOrder } from "./node.ts";
import { Rng } from "./rng.ts";

/** What a scenario can do with a node, whatever its State and Services. Every `Node` is one. */
export interface Driven {
  /** The node's name. */
  readonly name: string;
  /** The Events held for it, in send order. */
  held(): HeldEvent[];
  /** Delivers one held Event. */
  deliver(id: number): void;
  /** Its earliest timer deadline. */
  nextDeadline(): Timestamp | undefined;
  /** Fires its due timers; how many fired. */
  fireTimers(): number;
}

/**
 * The application's world outside the Stores, such as a simulated network:
 * what it will do next, and doing it once the clock gets there. It sends
 * into nodes through their sinks, so what it delivers is held like any
 * Event; a send from outside a Store's run takes the worker lane, as a
 * network's callback would.
 */
export interface World {
  /** The earliest time it has something to do; nothing by default. */
  nextTime?(): Timestamp | undefined;
  /** Does what is due at `now`. */
  advance?(now: Timestamp): void;
}

/** A world with nothing in it. */
export const noWorld: World = Object.freeze({});

/** One step of a scenario. */
export type Step =
  /** A held Event was delivered to the node at index `node` among the scenario's nodes. */
  | { readonly kind: "delivered"; readonly node: number; readonly event: HeldEvent }
  /** The clock moved to `to`; the world, then the timers, did what was due, and `fired` timers fired. */
  | { readonly kind: "advanced"; readonly to: Timestamp; readonly fired: number };

/** Why a scenario stopped. */
export type Stop =
  /** The stop condition held. */
  | "reached"
  /** Nothing is held, and no timer or world event is ahead. */
  | "quiet"
  /** The step budget ran out. */
  | "budget"
  /** The next thing to do lies past the time limit. */
  | "timeLimit";

/** A held Event a chooser can pick: the index of its node, and the Event. */
export interface Candidate {
  readonly node: number;
  readonly event: HeldEvent;
}

/**
 * Picks the next Event to deliver among those held, listed node by node,
 * each node's in send order. Returns an index into them; one past the end
 * picks the last.
 */
export type Chooser = (candidates: readonly Candidate[], rng: Rng) => number;

/** How `runUntil` runs. */
export interface RunUntil {
  /** The most steps it takes. */
  readonly steps: number;
  /** It stops when the next thing to do lies past this time. */
  readonly timeLimit?: Timestamp;
  /** It stops as soon as this holds, checked before each step and after the last. */
  readonly until: () => boolean;
}

// The production order within the first node that holds anything.
const productionOrder: Chooser = (candidates) => {
  const node = (candidates[0] as Candidate).node;
  const first: HeldEvent[] = [];
  for (const c of candidates) {
    if (c.node !== node) break;
    first.push(c.event);
  }
  return nextInQueueOrder(first) ?? 0;
};

/** Drives several nodes on one virtual clock. */
export class Scenario {
  /** The clock every node and simulated timer of the scenario shares. */
  readonly clock: ManualClock;
  /** The scenario's generator, also lent to the application's choices. */
  readonly rng: Rng;
  readonly #log: string[] = [];

  /**
   * A scenario starting at `start` on its clock, with choices from `seed`,
   * or drawn from `rng`, a generated run's.
   */
  constructor(seed: number | Rng, start: Timestamp) {
    this.rng = typeof seed === "number" ? new Rng(seed) : seed;
    this.clock = new ManualClock(start);
  }

  /** A scenario drawing from `rng`, a generated run's. */
  static withRng(rng: Rng, start: Timestamp): Scenario {
    return new Scenario(rng, start);
  }

  /** The seed its choices come from; `undefined` when they are replayed. */
  get seed(): number | undefined {
    return this.rng.seed;
  }

  /** Every step taken, in words, oldest first. */
  get log(): readonly string[] {
    return this.#log;
  }

  /** Adds `line` to the log, for a step of the test's own. */
  note(line: string): void {
    this.#log.push(line);
  }

  /** The failure report: the seed, the step count and the last `last` steps. */
  report(last: number): string {
    const n = this.#log.length;
    let out =
      this.seed === undefined
        ? `scenario on replayed choices failed after ${n} steps`
        : `scenario seed ${this.seed} failed after ${n} steps`;
    const skipped = Math.max(0, n - last);
    if (skipped > 0) out += `; the last ${last}:`;
    else if (n > 0) out += ":";
    for (let i = skipped; i < n; i++) {
      out += `\n  ${String(i + 1).padStart(4)}. ${this.#log[i]}`;
    }
    return out;
  }

  /**
   * One step: deliver a held Event if any node has one (of the first node
   * that has one, the Event its lanes would run next: production's order),
   * else advance the clock to the next timer deadline or world time, let the
   * world act, then fire the timers due. `undefined` when nothing is held or
   * ahead.
   */
  step(nodes: readonly Driven[], world: World): Step | undefined {
    return this.stepWith(nodes, world, productionOrder);
  }

  /**
   * `step`, with `choose` picking which held Event to deliver among every
   * node's: a seeded choice explores orders the bus alone would not make. A
   * chooser that keeps production's order within a node uses
   * `nextInQueueOrder`.
   */
  stepWith(nodes: readonly Driven[], world: World, choose: Chooser): Step | undefined {
    const candidates: Candidate[] = [];
    nodes.forEach((d, node) => {
      for (const event of d.held()) candidates.push({ node, event });
    });
    if (candidates.length !== 0) {
      const pick = Math.min(choose(candidates, this.rng), candidates.length - 1);
      const { node, event } = candidates[pick] as Candidate;
      const d = nodes[node] as Driven;
      this.#log.push(`${d.name}: deliver ${event.kind} to ${event.path}`);
      d.deliver(event.id);
      return { kind: "delivered", node, event };
    }
    const next = this.#nextTime(nodes, world);
    if (next === undefined) return undefined;
    const to = Math.max(next, this.clock.now());
    this.clock.set(to);
    checkSynchronous(world.advance?.(to), "a world's advance");
    let fired = 0;
    for (const d of nodes) fired += d.fireTimers();
    this.#log.push(`advance to ${to}: ${fired} timers fired`);
    return { kind: "advanced", to, fired };
  }

  /**
   * Steps until `until` holds, nothing is left, `steps` steps were taken,
   * or the next thing to do lies past `timeLimit`.
   */
  runUntil(nodes: readonly Driven[], world: World, options: RunUntil): Stop {
    const { steps, timeLimit, until } = options;
    for (let n = 0; n < steps; n++) {
      if (until()) return "reached";
      if (timeLimit !== undefined && !nodes.some((d) => d.held().length !== 0)) {
        const next = this.#nextTime(nodes, world);
        if (next !== undefined && next > timeLimit) return "timeLimit";
      }
      if (this.step(nodes, world) === undefined) return "quiet";
    }
    return until() ? "reached" : "budget";
  }

  /**
   * What is left: each node's held Events and next timer, and the world's
   * next time. For a stop that was not `reached`.
   */
  pending(nodes: readonly Driven[], world: World): string {
    let out = `at ${this.clock.now()}:\n`;
    for (const d of nodes) {
      const held = d.held();
      out += `  ${d.name}: ${held.length} held, next timer ${d.nextDeadline() ?? "none"}\n`;
      for (const e of held) {
        out += `    ${e.id} ${e.kind} to ${e.path} (${e.lane} lane, answers ${e.answers ?? "none"})\n`;
      }
    }
    out += `  world: next ${world.nextTime?.() ?? "none"}\n`;
    return out;
  }

  #nextTime(nodes: readonly Driven[], world: World): Timestamp | undefined {
    let next = world.nextTime?.();
    for (const d of nodes) {
      const t = d.nextDeadline();
      if (t !== undefined && (next === undefined || t < next)) next = t;
    }
    return next;
  }
}

interface Flight<M> {
  readonly at: Timestamp;
  readonly seq: number;
  readonly message: M;
}

function before<M>(a: Flight<M>, b: Flight<M>): boolean {
  return a.at < b.at || (a.at === b.at && a.seq < b.seq);
}

/**
 * What a simulated world has in flight: messages due at a time, delivered
 * in that order, and in the order they were sent when due together. On a
 * channel (one direction of a link, say), a message can also be kept after
 * the one before it, whatever delay it drew. What a message is, and what
 * delivering it means, are the world's: its `World` reports `nextTime`, and
 * delivers what `due` returns. Channels are told apart as `Map` keys are:
 * use numbers or strings for them.
 */
export class InFlight<M, C = undefined> {
  readonly #queue = new Heap<Flight<M>>(before);
  #sent = 0;
  // By channel, when its last message is due.
  readonly #last = new Map<C, Timestamp>();

  /** `message`, due at `at`. */
  sendAt(at: Timestamp, message: M): void {
    this.#queue.push({ at, seq: this.#sent++, message });
  }

  /**
   * `message` on `channel`, due at `at` or just after the channel's last
   * message, whichever is later: a channel's first message is due at `at`.
   * Returns when it is due. After a message due at the end of time
   * (`Number.MAX_SAFE_INTEGER` or later) every later one on its channel is
   * due then too, after it by sending.
   */
  sendInOrder(channel: C, at: Timestamp, message: M): Timestamp {
    const last = this.#last.get(channel);
    let due = at;
    if (last !== undefined) {
      const after = last >= Number.MAX_SAFE_INTEGER ? last : last + 1;
      if (after > due) due = after;
    }
    this.#last.set(channel, due);
    this.sendAt(due, message);
    return due;
  }

  /** What is in flight, in the order it will be delivered, with when each is due. */
  toList(): Array<readonly [Timestamp, M]> {
    // Taken out in order, then put back: the heap keeps no sorted copy.
    const taken: Flight<M>[] = [];
    for (let f = this.#queue.pop(); f !== undefined; f = this.#queue.pop()) taken.push(f);
    for (const f of taken) this.#queue.push(f);
    return taken.map((f) => [f.at, f.message] as const);
  }

  /** What it holds, in order, with when each is due: `InFlight [3: "a", 5: "b"]`. */
  [debugCustom](): string {
    return `InFlight [${this.toList()
      .map(([at, m]) => `${at}: ${debugValue(m)}`)
      .join(", ")}]`;
  }

  /** When the next message is due. */
  nextTime(): Timestamp | undefined {
    return this.#queue.peek()?.at;
  }

  /** Every message due at `now` or before, in order, taken out. */
  due(now: Timestamp): M[] {
    const out: M[] = [];
    for (let f = this.#queue.peek(); f !== undefined && f.at <= now; f = this.#queue.peek()) {
      this.#queue.pop();
      out.push(f.message);
    }
    return out;
  }

  /** How many messages are in flight. */
  get length(): number {
    return this.#queue.length;
  }

  /** Whether nothing is in flight. */
  isEmpty(): boolean {
    return this.#queue.length === 0;
  }
}

// Generated logs of a chain and its nodes' reports (the Rust port's
// tests/generated.rs, its generator): blocks every 5 seconds, sometimes two
// competing for a slot, at once, seconds apart or about the adoption window
// apart, sometimes one built on a stale tip; production reports timed at
// their production, as a producer sends them, in half the logs, and in the
// others some timed after it (seconds to minutes) or before it (within the
// clock skew tolerance or past it), which no producer sends, for the
// projection's determinism whatever it is fed; nodes with skewed clocks
// adopting them, some about five minutes late, around the adoption window's
// end, and restarting under new runs; idle stretches, and jumps of the
// newest time to the last competing pair's retention edge; stalls after
// which a block's production report arrives past its retention, settled only
// by reports kept longer; and reports that arrive late, some minutes late, a
// few past the retention. The log is in arrival order.
//
// Every draw is the Rust port's, in the same order and with the same bounds,
// so a seed makes the same log on every port whose world seeds alike.

import { type Rng, Swarm } from "causet/test";
import {
  ADOPTION_WINDOW_MS,
  CLOCK_SKEW_TOLERANCE_MS,
  CONTEXT_RETENTION_MS,
  CONTEXT_WINDOW_MS,
  type Event,
  type EventIdentity,
  identity,
  PROGRESS_SETTLE_BLOCKS,
  type ProducedBlockObservation,
  type Record,
  sameIdentity,
} from "../src/index.ts";

export const START = 1_000_000_000;
const SLOT_MS = 5_000;
const MINUTE = 60_000;

/**
 * How much longer than blocks the projection keeps reports: as far as a
 * kept block reads. Worked out here rather than read from the projection, so
 * that the contract's model stays its own.
 */
export const REPORTS_REACH_MS = Math.max(
  CONTEXT_WINDOW_MS,
  ADOPTION_WINDOW_MS + CLOCK_SKEW_TOLERANCE_MS,
);

export type Step =
  /** One to three slots, a block in each. */
  | "slots"
  /** Two blocks competing for one slot, produced at once, seconds apart, or about the adoption window apart. */
  | "compete"
  /** A block built on a stale tip. */
  | "stale"
  /** No block for a while. */
  | "idle"
  /** The newest time jumps to the last competing blocks' retention edge. */
  | "edge"
  /** A node restarts, under a new run. */
  | "restart"
  /**
   * A block whose production report is held back; two slots settle it; the
   * chain stalls past its retention, but not past what the reports that
   * settled it are kept for; then the report arrives.
   */
  | "stalled";

export const STEPS: ReadonlyArray<readonly [Step, number]> = [
  ["slots", 6],
  ["compete", 2],
  ["stale", 1],
  ["idle", 1],
  ["edge", 1],
  ["restart", 1],
  ["stalled", 1],
];

interface Node {
  readonly name: string;
  run: number;
  /** Its clock's offset from true time. */
  readonly skew: number;
  nextEvent: number;
}

export interface Block {
  readonly hash: string;
  readonly height: number;
  readonly slot: number;
}

/** Two blocks that competed for a slot. */
export interface Competition {
  /** When the first was produced, by true time, and how long after it the second was. */
  readonly at: number;
  readonly gap: number;
  /**
   * Their production times as read; the older's as claimed instead, half the
   * time, for the edges it would have read as given.
   */
  readonly olderMs: number;
  readonly newerMs: number;
  /** When another node adopted the first before its production, if one did. */
  readonly earlyMs: number | undefined;
  /** The tip they were built on. */
  readonly parent: Block;
  /** The newer block, and when its production report arrives. */
  readonly newer: Block;
  readonly newerArrival: number;
}

interface Arrival {
  at: number;
  readonly order: number;
  readonly record: Record;
}

export function adopted(block: Block, parent: Block): Event {
  return {
    kind: "tip_adopted",
    tip: {
      blockHash: block.hash,
      parentHash: parent.hash,
      height: block.height,
      globalSlot: block.slot,
    },
  };
}

/** The chain, its nodes, and the reports in flight to the log. */
export class Chain {
  /** The world's own stream: timings, delays, who adopts. */
  readonly world: Rng;
  readonly nodes: Node[];
  now = START;
  slot = 0;
  tip: Block;
  /** The tip's parent, for a block built on a stale tip. */
  behind: Block;
  /** Reports, by arrival time then generation order. */
  arrivals: Arrival[] = [];
  /** The last two blocks competing for a slot. */
  lastCompetition: Competition | undefined = undefined;
  /**
   * Whether production reports are timed after their production: by up to
   * 3 s, one in ten minutes later. A producer times its report at the
   * production; an eighth of the logs.
   */
  readonly lags: boolean;
  /**
   * How far before the production it claims a production report can be
   * timed: within the tolerance in an eighth of the logs, past it in a
   * quarter.
   */
  readonly leadLimit: number;
  /** Records to restart just before, where an edge is about to be read. */
  readonly restartBefore: EventIdentity[] = [];
  /** Each Edge step's recompute report, and the newer block, which it must reach. */
  edgeRecomputes: Array<readonly [EventIdentity, string]> = [];

  constructor(rng: Rng) {
    const world = rng.split();
    this.world = world;
    const count = world.between(3, 4);
    this.nodes = [];
    for (let n = 0; n < count; n++) {
      this.nodes.push({
        name: `node-${n}`,
        run: 0,
        skew: world.between(0, 2_000) - 1_000,
        nextEvent: 0,
      });
    }
    const mix = world.below(8);
    if (mix <= 3) [this.lags, this.leadLimit] = [false, 0];
    else if (mix === 4) [this.lags, this.leadLimit] = [true, 0];
    else if (mix === 5) [this.lags, this.leadLimit] = [false, CLOCK_SKEW_TOLERANCE_MS];
    else [this.lags, this.leadLimit] = [false, 4 * CLOCK_SKEW_TOLERANCE_MS];
    const genesis: Block = { hash: "genesis", height: 0, slot: 0 };
    this.tip = genesis;
    this.behind = genesis;
  }

  /** A node's report of `event`, `after` ms from now by true time, sent to the log with a delay. */
  report(node: number, after: number, event: Event): void {
    let delay: number;
    if (this.world.chance(1, 30)) delay = 15 * MINUTE + this.world.below(15 * MINUTE);
    else if (this.world.chance(1, 10)) delay = MINUTE + this.world.below(9 * MINUTE);
    else delay = this.world.below(5_000);
    const at = this.now + after;
    this.reportArriving(node, at, at + delay, event);
  }

  /** A node's report of `event` at true time `at`, arriving at `arrival`. */
  reportArriving(n: number, at: number, arrival: number, event: Event): EventIdentity {
    const node = this.nodes[n] as Node;
    node.nextEvent++;
    const record: Record = {
      sender: node.name,
      runId: `run-${node.run}`,
      eventId: node.nextEvent,
      timestampMs: at + node.skew,
      event,
    };
    this.arrivals.push({ at: arrival, order: this.arrivals.length, record });
    return identity(record);
  }

  #skew(node: number): number {
    return (this.nodes[node] as Node).skew;
  }

  /**
   * `producer` produces a block on `parent` in the current slot, `after` ms
   * from now, and adopts it itself. Its report is timed at the production,
   * or after it in a log with lags; in a log with leads, one report in three
   * is timed up to the lead limit before it, and with `past`, one in two
   * past the tolerance. Returns the block, and its production time as the
   * projection reads it and as claimed.
   */
  produce(
    producer: number,
    parent: Block,
    after: number,
    past: boolean,
  ): readonly [Block, number, number] {
    const block: Block = {
      hash: `h${parent.height + 1}s${this.slot}n${producer}`,
      height: parent.height + 1,
      slot: this.slot,
    };
    const produced: ProducedBlockObservation = {
      producedAtMs: this.now + after + this.#skew(producer),
      blockHash: block.hash,
      parentHash: parent.hash,
      blockHeight: block.height,
      globalSlot: block.slot,
    };
    const tolerance = CLOCK_SKEW_TOLERANCE_MS;
    let lead: number;
    if (this.lags) {
      lead = this.world.chance(1, 10)
        ? -(MINUTE + this.world.below(4 * MINUTE))
        : 0 - this.world.below(3_000);
    } else if (past && this.leadLimit > tolerance && this.world.chance(1, 2)) {
      lead = tolerance + 1 + this.world.below(this.leadLimit - tolerance);
    } else if (this.leadLimit > 0 && this.world.chance(1, 3)) {
      lead = this.world.below(this.leadLimit + 1);
    } else {
      lead = 0;
    }
    const claimed = produced.producedAtMs;
    const read = Math.min(claimed, claimed - lead + tolerance);
    this.report(producer, after - lead, { kind: "produced", block: produced });
    this.report(producer, after + 10, adopted(block, parent));
    return [block, read, claimed];
  }

  /**
   * Every node but the producers adopts one of `blocks` after a short while;
   * one in ten misses it, and one in twenty, coming back online, adopts it
   * about five minutes later, within seconds of the adoption window's end,
   * where competing blocks' windows differ. Each block comes with how long
   * after now it was produced.
   */
  adopt(
    blocks: ReadonlyArray<readonly [Block, Block, number]>,
    producers: readonly number[],
  ): void {
    for (let node = 0; node < this.nodes.length; node++) {
      if (producers.includes(node) || this.world.chance(1, 10)) continue;
      const [block, parent, produced] = blocks[this.world.below(blocks.length)] as readonly [
        Block,
        Block,
        number,
      ];
      const after = this.world.chance(1, 20)
        ? ADOPTION_WINDOW_MS - 3_000 + this.world.below(6_000)
        : 100 + this.world.below(3_000);
      this.report(node, produced + after, adopted(block, parent));
    }
  }

  nextSlot(): void {
    this.now += SLOT_MS;
    this.slot++;
  }

  producer(rng: Rng): number {
    return rng.below(this.nodes.length);
  }

  step(rng: Rng, step: Step): void {
    switch (step) {
      case "slots": {
        const slots = rng.between(1, 3);
        for (let i = 0; i < slots; i++) this.#slot(rng);
        break;
      }
      case "compete":
        this.#compete(rng);
        break;
      case "stale": {
        this.nextSlot();
        const producer = this.producer(rng);
        this.produce(producer, this.behind, 0, false);
        break;
      }
      case "idle":
        this.now += rng.between(1, 30) * MINUTE;
        break;
      // The newest event time moves to an edge of the last competing blocks'
      // retention: between their two production times (give or take a
      // second or two), where one is no longer kept and the other still is;
      // or up to four seconds inside where the older stops being the newer's
      // competitor, the newer still kept. Then a report from their slot
      // arrives, which recomputes the one kept, and half the time the
      // projection restarts just before it. A random idle stretch would
      // rarely land there.
      case "edge": {
        const competitor = rng.chance(1, 2);
        this.edge(rng, competitor);
        break;
      }
      case "restart": {
        const node = this.nodes[this.producer(rng)] as Node;
        node.run++;
        node.nextEvent = 0;
        break;
      }
      // Only the reports before the block's own, past the blocks' retention
      // but still kept, settle it (without this step, nothing generated
      // needed the contract to look that far).
      case "stalled": {
        const held = this.arrivals.length;
        this.#slot(rng);
        for (let i = 0; i < PROGRESS_SETTLE_BLOCKS; i++) this.#slot(rng);
        this.now += CONTEXT_RETENTION_MS + 1_000 + rng.below(REPORTS_REACH_MS - 5_000);
        // A report that settles nothing moves the newest time.
        const node = this.producer(rng);
        const now = this.now;
        this.reportArriving(node, now, now, { kind: "other" });
        (this.arrivals[held] as Arrival).at = now + 1_000;
        this.now += 1_000 + this.leadLimit;
        break;
      }
    }
  }

  // One slot, a block in it on the tip, adopted by the other nodes.
  #slot(rng: Rng): void {
    this.nextSlot();
    const producer = this.producer(rng);
    const parent = this.tip;
    const [block] = this.produce(producer, parent, 0, false);
    this.adopt([[block, parent, 0]], [producer]);
    this.behind = parent;
    this.tip = block;
  }

  #compete(rng: Rng): void {
    this.nextSlot();
    const n = this.nodes.length;
    const first = this.producer(rng);
    const second = (first + 1 + rng.below(n - 1)) % n;
    const parent = this.tip;
    // Same-slot blocks compete up to the adoption window apart: its edge is
    // drawn too, a few seconds either side, or reported up to a second
    // inside it, where the newer is still kept when the older is barely a
    // competitor.
    let gap: number;
    let inside: number | undefined;
    const spacing = this.world.below(8);
    if (spacing <= 2) gap = 0;
    else if (spacing <= 4) gap = this.world.below(30_000);
    else if (spacing === 5) gap = ADOPTION_WINDOW_MS - 5_000 + this.world.below(10_000);
    else {
      gap = 0;
      inside = this.world.below(1_000);
    }
    const aimed = inside !== undefined;
    const [a, olderMs, claimed] = this.produce(first, parent, 0, aimed);
    // Inside the window by the times as read, or, half the time, as claimed:
    // the edges of a projection reading a report past the tolerance as
    // given.
    const edgeMs = rng.chance(1, 2) ? claimed : olderMs;
    const skewB = this.#skew(second);
    if (inside !== undefined) gap = edgeMs + ADOPTION_WINDOW_MS - inside - this.now - skewB;
    const [b, newerMs] = this.produce(second, parent, gap, false);
    // Its production report, pushed before its own adoption.
    const newerArrival = (this.arrivals[this.arrivals.length - 2] as Arrival).at;
    // Half the time, and always just inside the window, another node adopts
    // the first up to the tolerance before its production as read, as its
    // clock reads.
    const others: number[] = [];
    for (let node = 0; node < n; node++) if (node !== first && node !== second) others.push(node);
    let earlyMs: number | undefined;
    if (others.length > 0 && (aimed || this.world.chance(1, 2))) {
      const node = others[this.world.below(others.length)] as number;
      const timed = olderMs - 1 - this.world.below(1_900);
      const at = timed - this.#skew(node);
      const arrival = at + this.world.below(5_000);
      this.reportArriving(node, at, arrival, adopted(a, parent));
      earlyMs = timed;
    }
    this.adopt(
      [
        [a, parent, 0],
        [b, parent, gap],
      ],
      [first, second],
    );
    this.lastCompetition = {
      at: this.now,
      gap,
      olderMs: edgeMs,
      newerMs,
      earlyMs,
      parent,
      newer: b,
      newerArrival,
    };
    // The next block decides; the chain goes on from the winner.
    this.behind = parent;
    this.tip = rng.chance(1, 2) ? b : a;
    // Half the ones just inside the window go straight to their competitor
    // edge, before later steps take the newest time past it.
    if (aimed && rng.chance(1, 2)) this.edge(rng, true);
  }

  /**
   * Moves the newest event time to an edge of the last competition:
   * `competitor`, where the older stops being the newer's competitor.
   */
  edge(rng: Rng, competitor: boolean): void {
    const c = this.lastCompetition;
    if (c === undefined) return;
    const node = this.producer(rng);
    let edge: number;
    if (!competitor) {
      // The cutoff at most at the newer's production as read: it is still
      // kept (with clock skews the range overshoots it by up to about 3.5 s,
      // and without this bound 65 of 1,093 recomputes reached no block kept).
      const drawn = c.at + CONTEXT_RETENTION_MS - 1_500 + rng.below(c.gap + 3_000);
      edge = Math.min(drawn, c.newerMs + CONTEXT_RETENTION_MS - this.#skew(node));
    } else {
      // The newest record's own time, so the cutoff lands there: past the
      // early adoption's reach, when there was one.
      const highest = Math.min(c.newerMs, c.olderMs + ADOPTION_WINDOW_MS);
      const lowest =
        c.earlyMs === undefined
          ? highest - 2_000
          : Math.min(c.earlyMs + ADOPTION_WINDOW_MS + 1, highest);
      const cutoff = lowest + rng.below(highest - lowest + 1);
      edge = cutoff + CONTEXT_RETENTION_MS - this.#skew(node);
    }
    // Not before the newer block's production has arrived, nor when a report
    // arriving first, timed later (a lagging one), has already taken the
    // cutoff past it: the recompute could not reach it.
    const keptUntil = c.newerMs + CONTEXT_RETENTION_MS;
    const overtaken = this.arrivals.some(
      (a) => a.at <= edge + 1_000 && a.record.timestampMs > keptUntil,
    );
    if (edge <= this.now || edge <= c.newerArrival || overtaken) return;
    this.now = edge;
    // Arriving now, before the recompute below: the cutoff has moved when it
    // is read.
    this.reportArriving(node, edge, edge, adopted(this.tip, this.behind));
    const late = this.producer(rng);
    const grandparent: Block = { ...c.parent, hash: "earlier" };
    // Timed, by its sender's clock, a second before the newer block's
    // production as read: within the windows it reads, so it is recomputed.
    const timed = c.newerMs - 1_000;
    const arrival = this.now + 1_000;
    const at = timed - this.#skew(late);
    const recompute = this.reportArriving(late, at, arrival, adopted(c.parent, grandparent));
    // What comes next arrives after it, even a report timed before its
    // production.
    this.now = arrival + this.leadLimit;
    this.edgeRecomputes.push([recompute, c.newer.hash]);
    if (rng.chance(1, 2)) this.restartBefore.push(recompute);
  }

  /** The log: every report, in arrival order. */
  log(): Record[] {
    const sorted = [...this.arrivals].sort((x, y) => x.at - y.at || x.order - y.order);
    this.arrivals = [];
    return sorted.map((a) => a.record);
  }
}

/** A generated log and its restart points. */
export function generate(rng: Rng): { log: Record[]; restarts: number[]; chain: Chain } {
  const chain = new Chain(rng);
  const swarm = new Swarm(rng, STEPS);
  while (rng.more()) chain.step(rng, swarm.pick(rng));
  const log = chain.log();
  const restarts = new Set<number>();
  const count = rng.below(4);
  for (let i = 0; i < count; i++) restarts.add(rng.below(log.length + 1));
  log.forEach((record, position) => {
    if (chain.restartBefore.some((id) => sameIdentity(id, identity(record)))) {
      restarts.add(position);
    }
  });
  return { log, restarts: [...restarts].sort((x, y) => x - y), chain };
}

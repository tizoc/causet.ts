// Simulated connections, transport and server Services.

import type { ManualClock, Mount, Reply, Sink, Timestamp } from "causet";
import { InFlight, type Rng, type World } from "causet/test";
import {
  type ConnectionId,
  connectionId,
  type DialId,
  type PeerId,
  type Sent,
  sentOf,
  type Wire,
  wireId,
} from "p2p";
import {
  type NodeServices,
  nodeP2p,
  type ReplyToken,
  type Req,
  type Resp,
  respOf,
  type Served,
} from "../../src/index.ts";

import { type Event, ms } from "./common.ts";

// ---------------------------------------------------------------------------
// The network

export type End = readonly [node: PeerId, number: ConnectionId];

/**
 * One connection between two nodes, known at each end by that end's own
 * number: the dialer first, then the end that accepted it (numbered once it
 * is).
 */
export interface Link {
  ends: [End, End];
  up: boolean;
}

/** The other end, as `me` sees it: the peer, and its own number. */
export function otherEnd(link: Link, me: PeerId): End {
  const [first, second] = link.ends;
  return first[0] === me ? second : first;
}

export function numberAt(link: Link, node: PeerId): ConnectionId {
  const [first, second] = link.ends;
  return first[0] === node ? first[1] : second[1];
}

export type Msg =
  | { readonly kind: "toP2p"; readonly to: PeerId; readonly event: Event }
  | { readonly kind: "served"; readonly reply: Reply<Served>; readonly event: Served }
  /** A dial connects: the end dialed accepts it. */
  | { readonly kind: "establish"; readonly link: number; readonly dial: DialId };

export type P2pMount = Mount<typeof nodeP2p.component>;

// A link's direction, as `InFlight` tells channels apart: by a number.
export function channel(link: number, from: PeerId): number {
  return link * 8 + from;
}

export class Net implements World {
  readonly world: Rng;
  readonly clock: ManualClock;
  readonly nodes = new Map<PeerId, { readonly sink: Sink; readonly mount: P2pMount }>();
  /** By ID, which is also the order they were made in. */
  readonly links = new Map<number, Link>();
  nextLink = 0;
  /** Each node's own count of its connections. */
  readonly numbers = new Map<PeerId, number>();
  /** The link each node's connection is. */
  readonly byEnd = new Map<PeerId, Map<ConnectionId, number>>();
  /** In order on each link, each way. */
  readonly flight = new InFlight<Msg, number>();
  /** Callbacks delivered, for replaying stale ones. */
  readonly delivered: Array<readonly [PeerId, Event]> = [];
  /** The requests each node received, by link and wire ID: an answer goes back on its request's link. */
  readonly requestsIn = new Set<string>();
  /** Dials in flight that fail when due: the pair was cut off. */
  readonly cut = new Set<number>();
  readonly violations: string[] = [];

  constructor(world: Rng, clock: ManualClock) {
    this.world = world;
    this.clock = clock;
  }

  number(node: PeerId): ConnectionId {
    const next = (this.numbers.get(node) ?? 0) + 1;
    this.numbers.set(node, next);
    return connectionId(next);
  }

  /** A callback to `to`, from the far end of `link`, after a link delay, in order. */
  deliver(link: number, from: PeerId, to: PeerId, event: Event): void {
    const at = this.clock.now() + ms + this.world.below(20) * ms;
    this.flight.sendInOrder(channel(link, from), at, { kind: "toP2p", to, event });
  }

  linkOf(node: PeerId, connection: ConnectionId): number | undefined {
    return this.byEnd.get(node)?.get(connection);
  }

  #setEnd(node: PeerId, connection: ConnectionId, link: number): void {
    let ends = this.byEnd.get(node);
    if (ends === undefined) {
      ends = new Map();
      this.byEnd.set(node, ends);
    }
    ends.set(connection, link);
  }

  isUp(node: PeerId, connection: ConnectionId): boolean {
    const link = this.linkOf(node, connection);
    return link !== undefined && (this.links.get(link) as Link).up;
  }

  /** The dialed end accepts the link, numbering it now: both ends hear it connected. */
  establish(link: number, dial: DialId): void {
    const established = this.links.get(link) as Link;
    const [dialer, number] = established.ends[0];
    const accepter = established.ends[1][0];
    const accepted = this.number(accepter);
    established.ends[1] = [accepter, accepted];
    established.up = true;
    this.#setEnd(accepter, accepted, link);
    this.deliver(link, accepter, dialer, {
      kind: "p2p.connected",
      peer: accepter,
      connection: number,
      dial,
    });
    this.deliver(link, dialer, accepter, {
      kind: "p2p.connected",
      peer: dialer,
      connection: accepted,
      dial: undefined,
    });
  }

  /** The network opens another connection between `a` and `b` on its own: each end numbers it, and hears it opened by the other. */
  openExtra(a: PeerId, b: PeerId): void {
    const link = this.nextLink++;
    const atA = this.number(a);
    const atB = this.number(b);
    this.links.set(link, {
      ends: [
        [a, atA],
        [b, atB],
      ],
      up: true,
    });
    this.#setEnd(a, atA, link);
    this.#setEnd(b, atB, link);
    this.deliver(link, b, a, { kind: "p2p.connected", peer: b, connection: atA, dial: undefined });
    this.deliver(link, a, b, { kind: "p2p.connected", peer: a, connection: atB, dial: undefined });
  }

  /**
   * `from` sends `to` six requests at once, spread over their links, as a
   * peer that does not keep to one request at a time would (wire IDs from
   * 1,000, past any its P2P uses here); and, on every link, answers nobody
   * asked for, under wire IDs 0 to 2. Those carry no value: one on the
   * connection and wire ID of `to`'s request out is, to P2P, that request's
   * answer.
   */
  flood(from: PeerId, to: PeerId): void {
    const links = this.linksBetween(from, to);
    if (links.length === 0) return;
    for (let n = 0; n < 6; n++) {
      const link = links[n % links.length] as number;
      const [, theirs] = otherEnd(this.links.get(link) as Link, from);
      const message: Wire<Req, Resp> = {
        kind: "request",
        wire: wireId(1_000 + n),
        request: { key: 10 + n, tag: 1_000 + n },
      };
      this.deliver(link, from, to, {
        kind: "p2p.received",
        peer: from,
        connection: theirs,
        message,
      });
    }
    for (const link of links) {
      const [, theirs] = otherEnd(this.links.get(link) as Link, from);
      for (let wire = 0; wire < 3; wire++) {
        const message: Wire<Req, Resp> = {
          kind: "response",
          wire: wireId(wire),
          response: undefined,
        };
        this.deliver(link, from, to, {
          kind: "p2p.received",
          peer: from,
          connection: theirs,
          message,
        });
      }
    }
  }

  /** The links up between `a` and `b`, in order. */
  linksBetween(a: PeerId, b: PeerId): number[] {
    const out: number[] = [];
    for (const [id, link] of this.links) {
      const ends = [link.ends[0][0], link.ends[1][0]];
      if (link.up && ends.includes(a) && ends.includes(b)) out.push(id);
    }
    return out;
  }

  /** Every dial between `a` and `b` still in flight fails when due. */
  cutDials(a: PeerId, b: PeerId): void {
    for (const [id, link] of this.links) {
      const [[dialer], [dialed, accepted]] = link.ends;
      const between = (dialer === a && dialed === b) || (dialer === b && dialed === a);
      if (between && !link.up && accepted === 0) this.cut.add(id);
    }
  }

  /** The link breaks: both ends hear it closed. */
  breakLink(link: number): void {
    const broken = this.links.get(link);
    if (broken === undefined || !broken.up) return;
    broken.up = false;
    const [[a, atA], [b, atB]] = broken.ends;
    this.deliver(link, b, a, { kind: "p2p.closed", peer: b, connection: atA });
    this.deliver(link, a, b, { kind: "p2p.closed", peer: a, connection: atB });
  }

  // Whether a delivered callback may be replayed: see `replayStale`.
  #isStale(to: PeerId, event: Event, responses: boolean): boolean {
    switch (event.kind) {
      case "p2p.received":
        if (event.message.kind === "response") return !this.isUp(to, event.connection);
        return !responses && !this.isUp(to, event.connection);
      case "p2p.closed":
      case "p2p.send_failed":
        return !responses && !this.isUp(to, event.connection);
      case "p2p.dial_failed":
        return !responses;
      case "p2p.connected":
        return false;
    }
  }

  /**
   * A callback delivered before, delivered again now: with `responses`, only
   * an old response, the stale callback that could answer a current request
   * reusing its wire ID. Otherwise also an old message, close or failure, or
   * a dial's failure; never a `p2p.connected`, which the transport reports
   * once.
   */
  replayStale(pick: number, responses: boolean): void {
    const stale = this.delivered.filter(([to, event]) => this.#isStale(to, event, responses));
    if (stale.length === 0) return;
    const [to, event] = stale[pick % stale.length] as readonly [PeerId, Event];
    this.flight.sendAt(this.clock.now() + ms, { kind: "toP2p", to, event });
  }

  nextTime(): Timestamp | undefined {
    return this.flight.nextTime();
  }

  advance(now: Timestamp): void {
    for (const msg of this.flight.due(now)) {
      switch (msg.kind) {
        case "toP2p": {
          const { to, event } = msg;
          if (event.kind === "p2p.received" && event.message.kind === "request") {
            const link = this.linkOf(to, event.connection);
            if (link !== undefined) this.requestsIn.add(`${link} ${to} ${event.message.wire}`);
          }
          this.delivered.push([to, event]);
          const { sink, mount } = this.nodes.get(to) as { sink: Sink; mount: P2pMount };
          sink.trySendToAsWorker(mount, nodeP2p.transportEvent, event);
          break;
        }
        case "served":
          msg.reply.trySendAsWorker(msg.event);
          break;
        case "establish": {
          const { link, dial } = msg;
          if (this.cut.delete(link)) {
            const [[dialer], [peer]] = (this.links.get(link) as Link).ends;
            this.deliver(link, peer, dialer, { kind: "p2p.dial_failed", peer, dial });
          } else {
            this.establish(link, dial);
          }
          break;
        }
      }
    }
  }
}

/** One node's transport and server, on the shared network. */
export function port(
  me: PeerId,
  net: Net,
): NodeServices["p2p"]["transport"] & NodeServices["server"] {
  return {
    /** Numbered now; connected 1 to 30 ms later, one in ten failing. */
    dial(peer: PeerId, dial: DialId): void {
      if (!net.nodes.has(peer) || net.world.chance(1, 10)) {
        net.flight.sendAt(net.clock.now() + ms, {
          kind: "toP2p",
          to: me,
          event: { kind: "p2p.dial_failed", peer, dial },
        });
        return;
      }
      const link = net.nextLink++;
      const number = net.number(me);
      net.links.set(link, {
        ends: [
          [me, number],
          [peer, connectionId(0)],
        ],
        up: false,
      });
      const ends = net.byEnd.get(me) ?? new Map<ConnectionId, number>();
      ends.set(number, link);
      net.byEnd.set(me, ends);
      const at = net.clock.now() + ms + net.world.below(30) * ms;
      net.flight.sendAt(at, { kind: "establish", link, dial });
    },

    /** Lost one in thirty; failed at once one in thirty, and always on a connection that is not up. */
    send(peer: PeerId, connection: ConnectionId, message: Wire<Req, Resp>): void {
      const sent: Sent = sentOf(message);
      const link = net.linkOf(me, connection);
      if (
        sent.kind === "response" &&
        link !== undefined &&
        !net.requestsIn.has(`${link} ${me} ${sent.wire}`)
      ) {
        net.violations.push(
          `PeerId(${me}) answered WireId(${sent.wire}) on ConnectionId(${connection}), not its request's`,
        );
      }
      const up = net.isUp(me, connection);
      if (!up || net.world.chance(1, 30)) {
        const failed: Event = { kind: "p2p.send_failed", peer, connection, sent };
        if (link !== undefined) net.deliver(link, peer, me, failed);
        else net.flight.sendAt(net.clock.now() + ms, { kind: "toP2p", to: me, event: failed });
        return;
      }
      if (net.world.chance(1, 30)) return;
      const [, theirs] = otherEnd(net.links.get(link as number) as Link, me);
      net.deliver(link as number, me, peer, {
        kind: "p2p.received",
        peer: me,
        connection: theirs,
        message,
      });
    },

    close(peer: PeerId, connection: ConnectionId): void {
      const link = net.linkOf(me, connection);
      if (link === undefined) return;
      const closed = net.links.get(link) as Link;
      if (!closed.up) return;
      closed.up = false;
      const [, theirs] = otherEnd(closed, me);
      net.deliver(link, me, peer, { kind: "p2p.closed", peer: me, connection: theirs });
    },

    /** Answers after up to 3 s, past a disconnect sometimes; one in five after 4 to 8 s, past the requester's timeout; one in ten never. */
    serve(token: ReplyToken, request: Req, reply: Reply<Served>): void {
      if (net.world.chance(1, 10)) return;
      const after = net.world.chance(1, 5)
        ? 4_000 + net.world.below(4_000)
        : net.world.below(3_000);
      const event: Served = { kind: "node.served", token, response: respOf(me, request) };
      net.flight.sendAt(net.clock.now() + ms + after * ms, { kind: "served", reply, event });
    },
  };
}

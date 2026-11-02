// Generated runs of two to four nodes over a simulated network: fetches
// between them, links that connect, lose messages, fail sends at once and
// break (with the dials in flight between the pair, at times), nodes that
// dial each other at once, disconnect and reconnect (each new connection
// numbering its wire IDs from 0 again), in half the runs parents that connect
// again whenever told a peer they want is gone, stale callbacks delivered on
// purpose, policy changes, and a server that answers at once, late, or never.
// The Rust port's examples/p2p-node/tests/generated.rs, draw for draw: a
// planted bug is found at the same run as there, once the two generators
// seed the world alike.
//
// The network is as a real transport is: each end numbers its own
// connections, a dial when it starts and an inbound connection when it is
// accepted, so the two ends of a link know it by different numbers and the
// order of numbers is not the order of establishment; a dial takes a while to
// connect; a pair can have several links up, some opened by the network
// itself; and a peer may send several requests at once.
//
// Checked after every root input: each node's invariants (P2P's limits;
// routes and reply tokens agreeing with what P2P holds), and across the nodes
// that every answer a node received is the one its peer sent for that very
// request. From the node's executions: no request's abort is reported after
// its peer's disconnection; P2P closes a connection only when the node
// disconnects the peer, after a failed send on it, or when it is a connection
// arriving that it will not use, never the answer to the dial it waits for,
// nor below the limit one the peer opened; only that dial fails, and only it
// or a connection the peer opened makes the peer ready; ready and gone are
// each reported once in turn (gone again only after a connect); a connect to
// a peer P2P holds no connection to dials, unless a dial is out, and no dial
// goes out while another is; a request is reported failed only after the
// failed send of that request, and answered only by a response on its own
// connection with its wire ID; and in the network, a node answers only on the
// link the request came on. Once quiet: every fetch offered has exactly one
// outcome, nothing is left in flight, both ends hold every link that is up
// and nothing else, each node was last told of each peer what it is, and told
// something after each connect that found it holding none (the dial's
// outcome, or a connection the peer opened), a parent that retries is
// connected to every peer it wants, and over the whole check at least half
// the fetches were accepted, a fifth answered, half the bounces with work in
// flight reached a new connection, and the retrying runs retried, so that
// refusing everything cannot pass.

import { type Mount, rootPath, Timer } from "causet";
import { fail, Group, Node, type Rng, Scenario, Swarm } from "causet/test";
import {
  type ConnectionId,
  connections,
  inboundCount,
  isDialing,
  isReady,
  outbound,
  outboundTo,
  type PeerId,
  peerId,
} from "p2p";
import { invariants, type NodeServices, node, nodeState, p2pSlot } from "../src/index.ts";
import {
  Accounts,
  Causes,
  groupChecks,
  linksAgree,
  name,
  Order,
  type TestNode,
  type View,
  view,
} from "./simulation/checks.ts";
import { counted, debug, start } from "./simulation/common.ts";
import { Net, port } from "./simulation/network.ts";

export { counted } from "./simulation/common.ts";

// ---------------------------------------------------------------------------
// Runs

type Step =
  | "deliver"
  | "fetch"
  | "connect"
  /** Two nodes dial each other at once. */
  | "simultaneous"
  /** The network opens another connection between two nodes. */
  | "extra"
  /** A peer sends six requests at once, and answers nobody asked for. */
  | "flood"
  | "disconnect"
  /** One link of a pair breaks; half the time, the dials between them in flight fail too. */
  | "break"
  | "stale"
  | "policy"
  /**
   * A node connects, and a connection the peer opened overtakes its dial;
   * then the pair is cut off, so the node is told the peer gone with its
   * dial still out, and connects again, which keeps the dial. However it
   * ends (it fails, or its connection comes and is cut, or it failed before
   * the cut and was not kept), the node must hear it.
   */
  | "overtaken"
  /**
   * Every link of a pair whose server is working on an answer breaks; the
   * requester, once it holds no connection, dials, and asks again as soon as
   * it holds a new one, which numbers wire IDs from 0 again, as the old
   * request's.
   */
  | "bounce";

const steps: ReadonlyArray<readonly [Step, number]> = [
  ["deliver", 4],
  ["fetch", 4],
  ["connect", 2],
  ["simultaneous", 1],
  ["extra", 1],
  ["flood", 1],
  ["disconnect", 1],
  ["break", 1],
  ["stale", 1],
  ["policy", 1],
  ["bounce", 1],
  ["overtaken", 1],
];

type RootMount = Mount<typeof node>;

/**
 * The nodes' parents: what each wants to be connected to, and, in a run that
 * retries, connecting again to a peer it wants as soon as it is told the
 * peer is gone.
 */
class Parents {
  readonly retry: boolean;
  /** By node index and peer. */
  readonly wants = new Map<string, readonly [number, PeerId]>();
  readonly #mounts: readonly RootMount[];
  readonly #causes: readonly Causes[];

  constructor(retry: boolean, mounts: readonly RootMount[], causes: readonly Causes[]) {
    this.retry = retry;
    this.#mounts = mounts;
    this.#causes = causes;
  }

  connect(all: readonly TestNode[], me: number, peer: PeerId): void {
    this.wants.set(`${me} ${peer}`, [me, peer]);
    (all[me] as TestNode).dispatch(this.#mounts[me] as RootMount, { kind: "node.connect", peer });
  }

  disconnect(all: readonly TestNode[], me: number, peer: PeerId): void {
    this.wants.delete(`${me} ${peer}`);
    (all[me] as TestNode).dispatch(this.#mounts[me] as RootMount, {
      kind: "node.disconnect",
      peer,
    });
  }

  /** The retries owed, then one step of the scenario. False once there is nothing left to do. */
  step(scenario: Scenario, all: readonly TestNode[], net: Net): boolean {
    let retried = false;
    all.forEach((n, me) => {
      const causes = this.#causes[me] as Causes;
      const gone = causes.gone;
      causes.gone = [];
      for (const peer of gone) {
        if (this.retry && this.wants.has(`${me} ${peer}`)) {
          n.dispatch(this.#mounts[me] as RootMount, { kind: "node.connect", peer });
          counted.retries++;
          retried = true;
        }
      }
    });
    return scenario.step(all, net) !== undefined || retried;
  }
}

/** One generated run: the property `check` runs. */
export function generated(rng: Rng): void {
  const scenario = Scenario.withRng(rng, start);
  const net = new Net(rng.split(), scenario.clock);
  const group = new Group<View>("p2p");
  const count = rng.between(2, 4);
  const ids: PeerId[] = [];
  for (let i = 0; i < count; i++) ids.push(peerId(i));
  const orders: Order[] = [];
  const causes: Causes[] = [];
  const accounts: Accounts[] = [];
  const all: TestNode[] = [];
  const mounts: RootMount[] = [];
  for (const id of ids) {
    const { timer, control } = Timer.simulated(scenario.clock);
    const services: NodeServices = {
      p2p: { transport: port(id, net), timer },
      server: port(id, net),
    };
    const n = Node.create(name(id), node, {
      state: nodeState(id),
      services,
      session: 1,
      clock: scenario.clock,
    })
      .withTimer(control)
      .check("node", invariants)
      .publish(group, view);
    const order = new Order();
    n.store.addObserver(order);
    orders.push(order);
    const cause = new Causes();
    n.store.addObserver(cause);
    causes.push(cause);
    const account = new Accounts();
    n.store.addObserver(account);
    accounts.push(account);
    net.nodes.set(id, { sink: n.sink, mount: n.mount(rootPath(node).child(p2pSlot)) });
    mounts.push(n.mount(rootPath(node)));
    all.push(n);
  }
  groupChecks(group, ids);
  const parents = new Parents(rng.chance(1, 2), mounts, causes);
  const otherIndex = (me: number): number => {
    const peer = rng.below(ids.length - 1);
    return peer >= me ? peer + 1 : peer;
  };
  const otherPeer = (me: number): PeerId => ids[otherIndex(me)] as PeerId;
  const step = (): boolean => parents.step(scenario, all, net);
  // Steps until `done`, at most `n` times.
  const stepUntil = (done: () => boolean, n: number): void => {
    for (let i = 0; i < n; i++) {
      if (done()) return;
      step();
    }
  };
  const p2pOf = (i: number) => (all[i] as TestNode).state.p2p;

  // Every pair connects first.
  for (let i = 0; i < ids.length; i++) {
    for (const b of ids.slice(i + 1)) parents.connect(all, i, b);
  }
  for (let i = 0; i < 10_000; i++) if (!step()) break;

  const swarm = new Swarm(rng, steps);
  while (rng.more()) {
    const kind = swarm.pick(rng);
    const me = rng.below(ids.length);
    const myId = ids[me] as PeerId;
    switch (kind) {
      case "deliver": {
        const n = rng.between(1, 8);
        for (let i = 0; i < n; i++) step();
        break;
      }
      case "fetch": {
        // A peer ready to take a request, mostly.
        const p2p = p2pOf(me);
        const free = ids.filter(
          (peer) => isReady(p2p, peer) && outboundTo(p2p, peer) === undefined,
        );
        // With none free, a fetch is mostly not offered; one in four is, and
        // refused.
        if (free.length === 0 && !rng.chance(1, 4)) break;
        const peer =
          free.length === 0 || rng.chance(1, 5)
            ? otherPeer(me)
            : (free[rng.below(free.length)] as PeerId);
        const key = rng.below(20);
        (all[me] as TestNode).dispatch(mounts[me] as RootMount, { kind: "node.fetch", peer, key });
        break;
      }
      case "connect":
        parents.connect(all, me, otherPeer(me));
        break;
      case "simultaneous": {
        const them = otherIndex(me);
        parents.connect(all, me, ids[them] as PeerId);
        parents.connect(all, them, myId);
        break;
      }
      case "extra":
        net.openExtra(myId, otherPeer(me));
        break;
      case "flood":
        net.flood(myId, otherPeer(me));
        break;
      case "disconnect":
        parents.disconnect(all, me, otherPeer(me));
        break;
      case "break": {
        const peer = otherPeer(me);
        const up = net.linksBetween(myId, peer);
        if (up.length !== 0) net.breakLink(up[rng.below(up.length)] as number);
        // Half the time the pair is cut off for a moment: the dials between
        // them in flight fail too.
        if (rng.chance(1, 2)) net.cutDials(myId, peer);
        break;
      }
      case "stale": {
        const pick = rng.next();
        const responses = rng.chance(2, 3);
        net.replayStale(pick, responses);
        break;
      }
      case "bounce": {
        let working: readonly [number, number] | undefined;
        for (let server = 0; server < ids.length && working === undefined; server++) {
          const token = (all[server] as TestNode).state.tokens.values()[0];
          if (token === undefined) continue;
          const requester = ids.indexOf(token.peer);
          if (requester !== -1) working = [requester, server];
        }
        // Drawn whether or not it is used, as Rust's `unwrap_or` evaluates
        // its argument.
        const fallback = [me, otherIndex(me)] as const;
        const [requester, server] = working ?? fallback;
        const peer = ids[server] as PeerId;
        const held = (): readonly ConnectionId[] => connections(p2pOf(requester), peer);
        const old = new Set(held());
        // Counted only with work in flight, on connections to break.
        const counts = working !== undefined && old.size !== 0;
        if (counts) counted.bounces++;
        for (const link of net.linksBetween(ids[requester] as PeerId, peer)) net.breakLink(link);
        // The requester hears its connections closed, dials, and holds
        // another.
        stepUntil(() => held().length === 0, 50);
        parents.connect(all, requester, peer);
        const fresh = (): boolean => held().some((c) => !old.has(c));
        stepUntil(fresh, 50);
        if (!fresh()) break;
        if (counts) counted.rebound++;
        const key = 10 + rng.below(10);
        (all[requester] as TestNode).dispatch(mounts[requester] as RootMount, {
          kind: "node.fetch",
          peer,
          key,
        });
        break;
      }
      case "overtaken": {
        const peer = ids[otherIndex(me)] as PeerId;
        if (connections(p2pOf(me), peer).length !== 0) break;
        parents.connect(all, me, peer);
        net.openExtra(peer, myId);
        const holds = (): boolean => connections(p2pOf(me), peer).length !== 0;
        stepUntil(holds, 50);
        for (const link of net.linksBetween(myId, peer)) net.breakLink(link);
        net.cutDials(myId, peer);
        stepUntil(() => !holds(), 50);
        // Every attempt counted; kept, those that reached the point: told
        // gone, the dial out.
        counted.overtaken++;
        if (!holds() && isDialing(p2pOf(me), peer)) counted.kept++;
        parents.connect(all, me, peer);
        break;
      }
      case "policy": {
        const fetch = !rng.chance(1, 5);
        const serve = !rng.chance(1, 5);
        (all[me] as TestNode).dispatch(mounts[me] as RootMount, {
          kind: "node.set_policy",
          policy: { fetch, serve },
        });
        break;
      }
    }
  }
  let quiet = false;
  for (let i = 0; i < 100_000 && !quiet; i++) quiet = !step();
  if (!quiet) fail("no end", "still busy after 100,000 steps: no end");

  ids.forEach((id, i) => {
    const v = (orders[i] as Order).violations;
    if (v.length !== 0) fail("abort order", `PeerId(${id}): ${v.join("; ")}`);
  });
  ids.forEach((id, i) => {
    const v = (causes[i] as Causes).violations;
    if (v.length !== 0) fail("causes", `PeerId(${id}): ${v.join("; ")}`);
  });
  ids.forEach((id, i) => {
    const v = (accounts[i] as Accounts).violations;
    if (v.length !== 0) fail("accounts", `PeerId(${id}): ${v.join("; ")}`);
  });
  if (net.violations.length !== 0) fail("network", net.violations.join("; "));
  linksAgree(net, all, ids, causes);
  // A parent that connects again whenever told a peer it wants is gone ends
  // connected to it.
  if (parents.retry) {
    counted.retrying++;
    for (const [me, peer] of parents.wants.values()) {
      if (!isReady(p2pOf(me), peer)) {
        fail(
          "a retrying parent connected",
          `PeerId(${ids[me]}) wants PeerId(${peer}), retried on every gone, and is not connected`,
        );
      }
    }
  }
  for (const n of all) {
    const state = n.state;
    for (const [correlation, fetch] of state.fetches) {
      if (fetch.outcome === undefined) {
        fail("an outcome per fetch", `Correlation(${correlation}) has no outcome: ${debug(fetch)}`);
      }
      counted.offered++;
      // A flood's unasked answer carries no value: not counted.
      if (fetch.outcome.kind === "answered" && fetch.outcome.response !== undefined)
        counted.answered++;
      else if (fetch.outcome.kind === "refused") counted.refused++;
    }
    if (!state.routes.isEmpty()) fail("routes left", `routes left: ${debug(state.routes)}`);
    if (!state.tokens.isEmpty()) fail("tokens left", `reply tokens left: ${debug(state.tokens)}`);
    if (inboundCount(state.p2p) !== 0) fail("inbound left", "inbound requests left");
    if (outbound(state.p2p).length !== 0) fail("outbound left", "outbound requests left");
  }
}

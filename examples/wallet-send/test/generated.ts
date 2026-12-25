// Generated runs of a light node and its full peers: sends from a few
// owners, hydrated over a simulated network by peers that lag, disconnect,
// restart or lie, with new blocks, mempool transactions, a wallet seeded
// late, and restarts of the light node.
//
// Checked after every root input: the light node's invariants (wallet
// send's, the probe lifecycle's, hydration's, the network layer's), and two
// checks across the nodes: everything the light node holds as checked at a
// root is what the chain had there, a leaf held as present is stored, and
// every probe it verifies is one its peer answered, as asked. Once a run is
// quiet: every send of the current run was answered exactly once, nothing
// stays reserved, no two queued transactions spend the same input, no send
// collected while its hydration's write was in flight, a send rejected for a
// failed write was rejected for its own hydration's, nothing is left in
// flight, and every stored UTXO is the chain's.
//
// Every draw is the Rust port's, in the same order and with the same
// bounds: a run makes the same steps and world on every port whose world
// seeds alike.

import assert from "node:assert/strict";
import { type Mount, Pending, type RequestId, rootPath, type Timestamp } from "causet";
import { type Driven, Group, Node as Harness, type Rng, Scenario, Swarm } from "causet/test";
import {
  type AnsweredProbe,
  baseUtxo,
  type Commitment,
  commitment,
  emptyPeers,
  type Fault,
  type FullPeerState,
  fullPeer,
  fullPeerState,
  LEDGER,
  Ledger,
  type NodeServices,
  type NodeState,
  node,
  nodeInvariants,
  nodeState,
  type Owner,
  PartialLedgerState,
  PEERS,
  type PeerId,
  type PeerServices,
  type ProbeRequest,
  type partialLedgerSync,
  type Root,
  type RpcId,
  requestKey,
  type SendResponse,
  sameProbeRequest,
  sameUtxo,
  type Utxo,
  WALLET_SEND,
  WalletSendState,
} from "../src/index.ts";
import { MS, Sim } from "./sim.ts";

const START: Timestamp = 1_000 * MS;
const OWNERS = 3;
const FAULTS: readonly Fault[] = [
  "alter_item",
  "drop_item",
  "duplicate_item",
  "extra_item",
  "other_root",
  "silent",
];

/** What a run does next. Each run uses some of these, picked by weight; the first is the simplest. */
type Step =
  /** A burst of deliveries. */
  | "deliver"
  | "send"
  /** The heartbeat that continues mempool scans. */
  | "heartbeat"
  | "mempool"
  | "block"
  | "catch_up"
  | "link"
  | "seed"
  /** An open send started again from outside. */
  | "start"
  /** An open send cancelled and started again. */
  | "cancel"
  | "restart_light"
  | "restart_peer";

const STEPS: ReadonlyArray<readonly [Step, number]> = [
  ["deliver", 4],
  ["send", 2],
  ["heartbeat", 1],
  ["mempool", 1],
  ["block", 1],
  ["catch_up", 1],
  ["link", 1],
  ["seed", 1],
  ["start", 1],
  ["cancel", 1],
  ["restart_light", 1],
  ["restart_peer", 1],
];

type LightNode = Harness<NodeState, NodeServices>;
type PeerNode = Harness<FullPeerState, PeerServices>;

interface Peer {
  readonly id: PeerId;
  readonly node: PeerNode;
  mount: Mount<typeof fullPeer>;
  /** The chain position it caught up to. */
  at: number;
  session: number;
}

/**
 * What a node shows the group: the light node, the cache entries checked at
 * a root and the probes being verified; a peer, the requests it answered.
 */
type View =
  | {
      readonly kind: "light";
      readonly checked: ReadonlyArray<readonly [Root, number, Commitment, boolean]>;
      readonly verifying: ReadonlyArray<readonly [PeerId, RequestId, ProbeRequest]>;
    }
  | { readonly kind: "peer"; readonly answered: ReadonlyMap<string, AnsweredProbe> };

function lightView(state: NodeState): View {
  const verifying: Array<readonly [PeerId, RequestId, ProbeRequest]> = [];
  for (const job of state.ledger.jobList()) {
    if (job.phase.kind === "verify_pending") {
      verifying.push([job.peer, job.phase.requestId, job.request]);
    }
  }
  return { kind: "light", checked: state.ledger.checked(), verifying };
}

const peerName = (peer: PeerId): string => `peer-${peer}`;

const showRoot = (root: Root): string => `Root(${root})`;

/** The checks across nodes. */
function groupChecks(group: Group<View>, sim: Sim): void {
  const light = (views: ReadonlyMap<string, View>) => {
    const view = views.get("light");
    return view?.kind === "light" ? view : undefined;
  };
  group.check("checked leaves are the chain's", (views) => {
    for (const [root, index, c, present] of light(views)?.checked ?? []) {
      const ledger = sim.ledgerAt(root);
      if (ledger === undefined) return `leaf ${index} checked at ${showRoot(root)}, never a root`;
      const there = ledger.get(index);
      const isThere = there !== undefined && commitment(there) === c;
      if (isThere !== present) {
        return `leaf ${index} at ${showRoot(root)}: held as ${present}, the chain says ${isThere}`;
      }
    }
    return undefined;
  });
  group.check("leaves held as present are stored", (views) => {
    for (const [root, index, c, present] of light(views)?.checked ?? []) {
      const stored = sim.partial.get(root)?.get(index);
      if (present && (stored === undefined || commitment(stored) !== c)) {
        return `leaf ${index} at ${showRoot(root)} is held as present, not stored`;
      }
    }
    return undefined;
  });
  group.check("probes verified are the ones answered", (views) => {
    for (const [peer, requestId, request] of light(views)?.verifying ?? []) {
      const view = views.get(peerName(peer));
      const asked = view?.kind === "peer" ? view.answered.get(requestKey(requestId)) : undefined;
      if (asked === undefined || !sameProbeRequest(asked.request, request)) {
        return `PeerId(${peer}) is verified for ${requestId.toString()}, answered as ${asked === undefined ? "None" : "another request"}`;
      }
    }
    return undefined;
  });
}

/** Every node, as the scenario drives them. */
const nodes = (light: LightNode, peers: readonly Peer[]): Driven[] => [
  light,
  ...peers.map((p) => p.node),
];

function newUtxo(sim: Sim, rng: Rng): Utxo {
  const owner: Owner = 1 + rng.below(OWNERS);
  const nonce = sim.freshNonce();
  return baseUtxo(owner, 1 + rng.below(40), nonce);
}

/** The wallet learns of `ledger`'s UTXOs, each with chance `numerator` in 4. */
function learn(
  light: LightNode,
  mount: Mount<typeof partialLedgerSync>,
  ledger: Ledger,
  rng: Rng,
  numerator: number,
): void {
  for (let owner = 1; owner <= OWNERS; owner++) {
    const entries = ledger
      .owned(owner)
      .filter(() => rng.chance(numerator, 4))
      .map(([index, utxo]) => [index, commitment(utxo), utxo.amount] as const);
    if (entries.length > 0) light.dispatch(mount, { kind: "ledger.wallet_seen", owner, entries });
  }
}

/**
 * One generated run; `lossy` Services lose answers, or send them past the
 * node's deadline. Returns the answers each RPC got, for a test that looks
 * into what the runs did.
 */
export function generated(rng: Rng, lossy: boolean): ReadonlyMap<RpcId, readonly SendResponse[]> {
  const scenario = Scenario.withRng(rng, START);
  // The world draws from a stream of its own.
  const sim = new Sim(rng.split(), scenario.clock, lossy, new Ledger());
  const genesis = new Ledger();
  const utxos = rng.between(2, 4 * OWNERS);
  for (let i = 0; i < utxos; i++) {
    const utxo = newUtxo(sim, rng);
    genesis.set(genesis.freeLeaf() as number, utxo);
  }
  sim.chain = [[genesis.root(), genesis.clone()]];
  const group = new Group<View>("ledger");

  let session = 1;
  const [services, timers] = sim.lightServices(scenario.clock);
  const light: LightNode = Harness.create("light", node, {
    state: nodeState(0n, genesis.root()),
    services,
    session,
    clock: scenario.clock,
  })
    .withTimer(timers)
    .check("light node", nodeInvariants)
    .publish(group, lightView);
  const root = rootPath(node);
  const mount = light.mount(root);
  const walletMount = light.mount(root.child(WALLET_SEND));
  const ledgerMount = light.mount(root.child(LEDGER));
  sim.lightAt(light.sink, light.mount(root.child(PEERS)));

  const peers: Peer[] = [];
  const count = rng.between(1, 3);
  for (let id = 1; id <= count; id++) {
    const fault: Fault = rng.chance(1, 2) ? "honest" : rng.pick(FAULTS);
    const peerNode: PeerNode = Harness.create(peerName(id), fullPeer, {
      state: fullPeerState(id, fault),
      services: { wire: sim.peerWire() },
      session: 1,
      clock: scenario.clock,
    }).publish(group, (state): View => ({ kind: "peer", answered: state.answered }));
    const peerMount = peerNode.mount(rootPath(fullPeer));
    sim.peerAt(id, peerNode.sink, peerMount);
    if (rng.chance(1, 4)) sim.slow(id);
    peerNode.dispatch(peerMount, { kind: "peer.caught_up", ledger: genesis.clone() });
    sim.connect(id);
    peers.push({ id, node: peerNode, mount: peerMount, at: 0, session: 1 });
  }
  groupChecks(group, sim);

  learn(light, ledgerMount, genesis, rng, 3);
  let seeded = rng.chance(2, 3);
  if (seeded) light.dispatch(ledgerMount, { kind: "ledger.seeded" });
  let tip = 0;
  let nextRpc = 1;
  const thisRun = new Set<RpcId>();
  const openRpcs = (): RpcId[] => [...light.state.rpc.keys()].sort((a, b) => a - b);

  const swarm = new Swarm(rng, STEPS);
  while (rng.more()) {
    switch (swarm.pick(rng)) {
      // A burst of deliveries, so sends finish between other steps and an
      // owner can send again.
      case "deliver": {
        const burst = rng.between(1, 8);
        for (let i = 0; i < burst; i++) scenario.step(nodes(light, peers), sim);
        break;
      }
      case "send": {
        // Owner 1 sends most, so sends of one owner follow each other.
        const from = rng.chance(1, 2) ? 1 : 1 + rng.below(OWNERS);
        const to = 1 + rng.below(OWNERS);
        const amount = 1 + rng.below(60);
        const fee = rng.below(3);
        const rpcId = nextRpc++;
        thisRun.add(rpcId);
        light.dispatch(mount, {
          kind: "node.send",
          rpcId,
          req: { from, to, amount, fee, memo: "" },
        });
        break;
      }
      case "heartbeat":
        light.dispatch(mount, { kind: "node.check_timeouts" });
        break;
      case "mempool": {
        const outputs = [newUtxo(sim, rng)];
        light.dispatch(mount, { kind: "node.mempool_tx", inputs: [], outputs });
        break;
      }
      case "block": {
        // A new block: a UTXO spent elsewhere, one or two new ones, which the
        // wallet usually learns of.
        const ledger = sim.newest()[1].clone();
        if (rng.chance(1, 3) && ledger.size > 0) ledger.delete(rng.pick(ledger.indexes()));
        const added = new Ledger();
        const fresh = rng.between(1, 2);
        for (let i = 0; i < fresh; i++) {
          const utxo = newUtxo(sim, rng);
          const index = ledger.freeLeaf();
          if (index !== undefined) {
            ledger.set(index, utxo);
            added.set(index, utxo);
          }
        }
        const blockRoot = ledger.root();
        sim.chain.push([blockRoot, ledger.clone()]);
        tip++;
        light.dispatch(mount, { kind: "node.new_tip", tip: BigInt(tip), root: blockRoot });
        learn(light, ledgerMount, added, rng, 3);
        // Most peers follow the chain closely.
        const newest = sim.chain.length - 1;
        for (const peer of peers) {
          if (rng.chance(2, 3)) {
            peer.at = newest;
            peer.node.dispatch(peer.mount, { kind: "peer.caught_up", ledger: ledger.clone() });
          }
        }
        break;
      }
      case "catch_up": {
        // A peer catches up: one block, or to the tip.
        const newest = sim.chain.length - 1;
        const peer = peers[rng.below(peers.length)] as Peer;
        if (peer.at < newest) {
          peer.at = rng.chance(1, 2) ? newest : peer.at + 1;
          const ledger = (sim.chain[peer.at] as readonly [Root, Ledger])[1].clone();
          peer.node.dispatch(peer.mount, { kind: "peer.caught_up", ledger });
        }
        break;
      }
      case "link": {
        const id = (peers[rng.below(peers.length)] as Peer).id;
        if (sim.isUp(id)) sim.disconnect(id);
        else sim.connect(id);
        break;
      }
      case "seed":
        if (!seeded) {
          learn(light, ledgerMount, sim.newest()[1].clone(), rng, 4);
          light.dispatch(ledgerMount, { kind: "ledger.seeded" });
          seeded = true;
        }
        break;
      // An open send started again from outside, possibly while its
      // hydration probes or stores, which the node refuses.
      case "start": {
        const open = openRpcs();
        if (open.length > 0) {
          const rpcId = open[rng.below(open.length)] as RpcId;
          light.dispatch(walletMount, { kind: "wallet_send.start", rpcId });
        }
        break;
      }
      // An open send cancelled and started again: a replacement attempt,
      // whose hydration may meet what the cancelled one left in flight. No
      // send waits for those writes any more. Usually the run first goes on
      // until some send's hydration is storing, a short window a random step
      // would rarely hit.
      case "cancel": {
        const storing = (): RpcId | undefined =>
          openRpcs().find(
            (rpcId) => light.state.ledger.hydrations.get(rpcId)?.stage.kind === "storing",
          );
        let target: RpcId | undefined;
        if (rng.chance(2, 3)) {
          for (let i = 0; i < 200; i++) {
            target = storing();
            if (target !== undefined) break;
            if (scenario.step(nodes(light, peers), sim) === undefined) break;
          }
        }
        const open = openRpcs();
        if (target === undefined && open.length > 0) target = open[rng.below(open.length)];
        if (target !== undefined) {
          const query = light.state.ledger.hydrationQuery(target);
          if (query !== undefined) sim.abandoned.add(requestKey(query));
          light.dispatch(mount, { kind: "node.cancel", rpcId: target });
          light.dispatch(walletMount, { kind: "wallet_send.start", rpcId: target });
        }
        break;
      }
      case "restart_light": {
        // The light node restarts: it keeps the chain, the mempool and the
        // wallet cache; the RPCs, the work in progress, the connections and
        // the probes are gone.
        session++;
        const kept = light.state;
        const ledger = kept.ledger.clone();
        const state: NodeState = {
          ...kept,
          rpc: new Map(),
          walletSend: WalletSendState.empty(),
          deadlines: Pending.empty(),
          peers: emptyPeers(),
          ledger: new PartialLedgerState(new Map(), ledger.cache, ledger.seeded),
        };
        const [restartServices, restartTimers] = sim.lightServices(scenario.clock);
        light.restart({ state, services: restartServices, session }).withTimer(restartTimers);
        sim.lightAt(light.sink, light.mount(root.child(PEERS)));
        thisRun.clear();
        break;
      }
      case "restart_peer": {
        // A full peer restarts, keeping its ledgers.
        const peer = peers[rng.below(peers.length)] as Peer;
        peer.session++;
        peer.node.restart({
          state: peer.node.state,
          services: { wire: sim.peerWire() },
          session: peer.session,
        });
        peer.mount = peer.node.mount(rootPath(fullPeer));
        sim.peerAt(peer.id, peer.node.sink, peer.mount);
        break;
      }
    }
  }

  // The world calms down: every peer caught up and connected, the wallet
  // seeded. Then the run goes quiet, the heartbeat given whenever a mempool
  // scan waits for it.
  const newest = sim.chain.length - 1;
  for (const peer of peers) {
    if (peer.at < newest) {
      peer.at = newest;
      const ledger = (sim.chain[newest] as readonly [Root, Ledger])[1].clone();
      peer.node.dispatch(peer.mount, { kind: "peer.caught_up", ledger });
    }
    sim.connect(peer.id);
  }
  if (!seeded) light.dispatch(ledgerMount, { kind: "ledger.seeded" });
  let settled = false;
  for (let i = 0; i < 1_000; i++) {
    const all = nodes(light, peers);
    const stop = scenario.runUntil(all, sim, { steps: 100_000, until: () => false });
    if (stop !== "quiet") assert.fail(`${stop}: ${scenario.pending(all, sim)}`);
    const next = light.state.walletSend.nextMempoolScanRequest();
    if (next.ok && next.request === undefined) {
      settled = true;
      break;
    }
    light.dispatch(mount, { kind: "node.check_timeouts" });
  }
  if (!settled) assert.fail("mempool scans never finished");

  if (sim.violations.length > 0) assert.fail(sim.violations.join("; "));
  for (const [rpcId, responses] of sim.responses) {
    if (responses.length !== 1)
      assert.fail(`RpcId(${rpcId}) was answered ${responses.length} times`);
  }
  for (const rpcId of thisRun) {
    if (!sim.responses.has(rpcId)) assert.fail(`RpcId(${rpcId}) was never answered`);
  }
  const state = light.state;
  if (state.rpc.size > 0) assert.fail(`RPCs left pending: ${[...state.rpc.keys()].join(", ")}`);
  if (state.walletSend.working().length > 0) assert.fail("work left in progress");
  for (let owner = 1; owner <= OWNERS; owner++) {
    if (!state.walletSend.ownerIsAvailable(Number.MAX_SAFE_INTEGER, owner)) {
      assert.fail(`${owner} left reserved`);
    }
  }
  if (state.ledger.jobs.size > 0) assert.fail(`probes left: ${state.ledger.jobs.size}`);
  if (state.ledger.hydrations.size > 0)
    assert.fail(`hydrations left: ${state.ledger.hydrations.size}`);
  if (state.peers.outstanding.size > 0) assert.fail("requests left out");
  if (!state.deadlines.isEmpty()) assert.fail("hydration deadlines left");
  if (state.walletSend.awaited().length > 0) assert.fail("deadlines left");
  // No two queued transactions spend the same input.
  const spent = new Set<Commitment>();
  for (const responses of sim.responses.values()) {
    for (const response of responses) {
      if (response.txId === undefined) continue;
      for (const input of (sim.proved.get(response.txId) ?? assert.fail("a proved tx")).inputs) {
        if (spent.has(input)) assert.fail(`Commitment(${input}) is spent twice`);
        spent.add(input);
      }
    }
  }
  // Every UTXO stored as proved is the chain's at its root.
  for (const [storedRoot, leaves] of sim.partial) {
    const ledger = sim.ledgerAt(storedRoot) ?? assert.fail("a root of the chain");
    for (const [index, utxo] of leaves) {
      if (!sameUtxo(ledger.get(index), utxo)) {
        assert.fail(`stored leaf ${index} at ${showRoot(storedRoot)}`);
      }
    }
  }
  return sim.responses;
}

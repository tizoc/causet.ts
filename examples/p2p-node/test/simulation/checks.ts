// Cross-node and execution-order invariant checks.

import {
  causalExecutionId,
  Debug,
  type ExecutionId,
  type Payload,
  payloadAs,
  type SortedMap,
} from "causet";
import type { Execution, InlineCall, Observer, Refusal } from "causet/observers";
import { fail, type Group, type Node } from "causet/test";
import {
  type ConnectionId,
  connections,
  type DialId,
  holdsConnection,
  isDialing,
  isReady,
  maxConnections,
  type PeerId,
  type WireId,
} from "p2p";
import {
  type NodeAction,
  type NodeServices,
  type NodeState,
  nodeAction,
  nodeP2p,
  type Resp,
  type ServedKey,
  sameResp,
} from "../../src/index.ts";

import { counted, debug, type Event, sameDial } from "./common.ts";
import { type End, type Net, numberAt, otherEnd } from "./network.ts";

// ---------------------------------------------------------------------------
// Checks

/** What a node shows the group: what it served, and what it was answered. */
export interface View {
  readonly served: SortedMap<ServedKey, Resp>;
  /** `[server, key, tag, answer]`. */
  readonly answered: ReadonlyArray<readonly [PeerId, number, number, Resp]>;
}

export function view(state: NodeState): View {
  const answered: Array<readonly [PeerId, number, number, Resp]> = [];
  for (const [correlation, fetch] of state.fetches) {
    const o = fetch.outcome;
    if (o?.kind === "answered" && o.response !== undefined) {
      answered.push([fetch.peer, fetch.key, correlation, o.response]);
    }
  }
  return { served: state.served, answered };
}

export function name(peer: PeerId): string {
  return `node-${peer}`;
}

export function groupChecks(group: Group<View>, peers: readonly PeerId[]): void {
  group.check("an answer is the one its peer sent for that request", (views) => {
    for (const me of peers) {
      const mine = views.get(name(me));
      if (mine === undefined) continue;
      for (const [server, key, tag, answer] of mine.answered) {
        const sent = views.get(name(server))?.served.get([me, tag]);
        if (answer.tag !== tag || answer.key !== key || !sameResp(sent, answer)) {
          return `PeerId(${me}) took ${debug(answer)} from PeerId(${server}) for key ${key} tag ${tag}; it sent ${Debug.option(debug, sent)}`;
        }
      }
    }
    return undefined;
  });
}

/**
 * Check 4: in the order the node lowered them, an abort for a peer never
 * follows its disconnection without a new request between.
 */
export class Order implements Observer {
  /** Per peer, whether its disconnection is the latest thing seen of it. */
  readonly gone = new Map<PeerId, boolean>();
  readonly violations: string[] = [];

  actionStart(_: Execution, payload: Payload): void {
    const action = payloadAs(payload, nodeAction);
    if (action?.kind !== "node.from_p2p") return;
    const output = action.output;
    switch (output.kind) {
      case "p2p.peer_disconnected":
        this.gone.set(output.peer, true);
        break;
      case "p2p.rpc_request_started":
        this.gone.set(output.peer, false);
        break;
      case "p2p.rpc_request_aborted":
        if (this.gone.get(output.peer) ?? false) {
          this.violations.push(`PeerId(${output.peer}): aborted after its disconnection`);
        }
        break;
      default:
        break;
    }
  }
}

export const p2pPath = "/p2p";

/**
 * Every input reaching P2P is accounted for, from the observer calls alone:
 * an Event at P2P (a transport callback or a timer) is acted on or refused,
 * as the Action its adapter queued, before it settles; an Intent the node
 * calls inline for a connect or a disconnect is reduced or refused within
 * the node's execution.
 */
export class Accounts implements Observer {
  /** Events at P2P whose Action was neither acted on nor refused yet. */
  readonly callbacks = new Set<ExecutionId>();
  /** The node's executions whose Intent was neither reduced nor refused. */
  readonly intents = new Set<ExecutionId>();
  readonly violations: string[] = [];

  eventStart(exec: Execution): void {
    if (exec.path === p2pPath) {
      this.callbacks.add(exec.meta.id);
      counted.callbacks++;
    }
  }

  actionStart(exec: Execution, payload: Payload): void {
    if (exec.path === p2pPath) {
      this.callbacks.delete(causalExecutionId(exec.meta));
      return;
    }
    const kind = payloadAs(payload, nodeAction)?.kind;
    if (kind === "node.connect" || kind === "node.disconnect") {
      this.intents.add(exec.meta.id);
      counted.intents++;
    }
  }

  inlineAction(inline: InlineCall): void {
    if (inline.path === p2pPath) this.intents.delete(inline.within);
  }

  actionRefused(refusal: Refusal): void {
    if (refusal.path !== p2pPath) return;
    const sent = refusal.sent;
    switch (sent.kind) {
      case "queued":
        if (this.callbacks.delete(sent.origin.causal)) counted.callbacksRefused++;
        break;
      case "inline":
        if (this.intents.delete(sent.at)) counted.intentsRefused++;
        break;
      default:
        this.violations.push(`${refusal.kind}: refused, sent ${debug(sent)}`);
        break;
    }
  }

  actionFinish(exec: Execution): void {
    if (this.intents.delete(exec.meta.id)) {
      this.violations.push(`${exec.kind}: its Intent was neither reduced nor refused`);
    }
  }

  eventSettled(exec: Execution): void {
    if (this.callbacks.delete(exec.meta.id)) {
      this.violations.push(`${exec.kind}: neither acted on nor refused`);
    }
  }
}

/** What a node's P2P is executing, for the effects and outputs it makes. */
export type Cause =
  | { readonly kind: "disconnect"; readonly peer: PeerId }
  | { readonly kind: "transport"; readonly event: Event }
  | { readonly kind: "other" };

export const other: Cause = { kind: "other" };

/**
 * Checks 5 to 7, from the node's executions: why P2P closes a connection,
 * which dial can fail or make the peer ready, which send a failed request's
 * was, which message answered a request, that a connect to a peer P2P holds
 * no connection to dials unless a dial is out, and that no dial goes out
 * while another is. The dial waited for is the last one asked of the
 * transport, until answered or the node disconnects the peer. None of this
 * restates how P2P chooses among connections, only what it may do.
 *
 * The node's Intents reach P2P inline, and are read as P2P's own, through
 * `inlineAction`; transport callbacks are P2P's queued ones. A lowered
 * output's action runs inside the execution that made it, so it leaves the
 * cause.
 */
export class Causes implements Observer {
  cause: Cause = other;
  readonly awaited = new Map<PeerId, DialId>();
  /** The connection of the `p2p.connected` executing, if it answers the dial waited for. */
  answering: End | undefined = undefined;
  /** Each peer's last request sent: its connection and wire ID. */
  readonly lastRequest = new Map<PeerId, readonly [ConnectionId, WireId]>();
  /** What P2P holds: each connection from its admitted `p2p.connected` until it closes, fails, or P2P closes it; for the limit. */
  readonly held = new Map<PeerId, Set<ConnectionId>>();
  /**
   * Each peer's last readiness report (ready or gone), and whether a report
   * is owed since: a dial went out, or a connect kept the one out.
   */
  readonly reported = new Map<PeerId, [ready: boolean, owed: boolean]>();
  /**
   * P2P was asked to dial a peer it holds no connection to and is not
   * dialing, inline within this execution: a dial must go out before it
   * settles.
   */
  connecting: readonly [PeerId, ExecutionId] | undefined = undefined;
  /** The peers reported gone, for the parent's retries. */
  gone: PeerId[] = [];
  readonly violations: string[] = [];

  #heldOf(peer: PeerId): Set<ConnectionId> {
    let held = this.held.get(peer);
    if (held === undefined) {
      held = new Set();
      this.held.set(peer, held);
    }
    return held;
  }

  #owe(peer: PeerId): void {
    const r = this.reported.get(peer);
    if (r === undefined) this.reported.set(peer, [false, true]);
    else r[1] = true;
  }

  #lastRequestIs(peer: PeerId, connection: ConnectionId, wire: WireId): boolean {
    const last = this.lastRequest.get(peer);
    return last !== undefined && last[0] === connection && last[1] === wire;
  }

  #isAnswering(peer: PeerId, connection: ConnectionId): boolean {
    const a = this.answering;
    return a !== undefined && a[0] === peer && a[1] === connection;
  }

  actionStart(_: Execution, payload: Payload): void {
    const action = payloadAs(payload, nodeAction);
    if (action !== undefined) {
      this.#nodeAction(action);
      return;
    }
    const p2p = payloadAs(payload, nodeP2p.actions);
    if (p2p === undefined) return;
    this.answering = undefined;
    const event = p2p.transport();
    if (event === undefined) {
      this.cause = other;
      return;
    }
    switch (event.kind) {
      case "p2p.dial_failed":
        if (!sameDial(this.awaited.get(event.peer), event.dial)) {
          this.violations.push(`PeerId(${event.peer}): a dial it no longer waits for failed it`);
        }
        this.awaited.delete(event.peer);
        break;
      case "p2p.connected":
        if (event.dial !== undefined && sameDial(this.awaited.get(event.peer), event.dial)) {
          this.awaited.delete(event.peer);
          this.answering = [event.peer, event.connection];
        }
        this.#heldOf(event.peer).add(event.connection);
        break;
      case "p2p.closed":
      case "p2p.send_failed":
        this.#heldOf(event.peer).delete(event.connection);
        break;
      default:
        break;
    }
    this.cause = { kind: "transport", event };
  }

  #nodeAction(action: NodeAction): void {
    if (action.kind !== "node.from_p2p") {
      this.cause = other;
      return;
    }
    const output = action.output;
    const cause = this.cause;
    switch (output.kind) {
      case "p2p.rpc_failed": {
        const { peer } = output;
        const own =
          cause.kind === "transport" &&
          cause.event.kind === "p2p.send_failed" &&
          cause.event.sent.kind === "request" &&
          cause.event.peer === peer &&
          this.#lastRequestIs(peer, cause.event.connection, cause.event.sent.wire);
        if (!own) this.violations.push(`PeerId(${peer}): failed, not after its request's send`);
        break;
      }
      // Answered only on its request's connection, with its wire ID.
      case "p2p.rpc_response_received": {
        const { peer } = output;
        const own =
          cause.kind === "transport" &&
          cause.event.kind === "p2p.received" &&
          cause.event.message.kind === "response" &&
          cause.event.peer === peer &&
          this.#lastRequestIs(peer, cause.event.connection, cause.event.message.wire);
        if (!own) this.violations.push(`PeerId(${peer}): answered off its request's connection`);
        break;
      }
      // Gone once, but again after a connect.
      case "p2p.peer_disconnected": {
        const { peer } = output;
        const r = this.reported.get(peer);
        if (r !== undefined && !r[0] && !r[1]) {
          this.violations.push(`PeerId(${peer}): reported gone twice`);
        }
        this.reported.set(peer, [false, false]);
        this.gone.push(peer);
        break;
      }
      // Ready only by the dial waited for, or a connection the peer opened;
      // and not twice.
      case "p2p.peer_ready": {
        const { peer } = output;
        if (this.reported.get(peer)?.[0] ?? false) {
          this.violations.push(`PeerId(${peer}): reported ready twice`);
        }
        this.reported.set(peer, [true, false]);
        const by =
          cause.kind === "transport" &&
          cause.event.kind === "p2p.connected" &&
          cause.event.peer === peer &&
          (cause.event.dial === undefined || this.#isAnswering(peer, cause.event.connection));
        if (!by) this.violations.push(`PeerId(${peer}): ready, not by a dial it waits for`);
        break;
      }
      default:
        break;
    }
  }

  /** P2P's own Intents, which the node calls inline: read as P2P's, so any parent calling it inline is observed alike. */
  inlineAction(inline: InlineCall, payload: Payload): void {
    const intent = payloadAs(payload, nodeP2p.actions)?.intent();
    if (intent === undefined) return;
    switch (intent.kind) {
      case "p2p.disconnect":
        this.awaited.delete(intent.peer);
        this.held.delete(intent.peer);
        this.cause = { kind: "disconnect", peer: intent.peer };
        break;
      // Holding none, it dials; already dialing, that dial is kept and owes
      // a report again.
      case "p2p.dial": {
        const held = this.held.get(intent.peer);
        if (held === undefined || held.size === 0) {
          if (this.awaited.has(intent.peer)) this.#owe(intent.peer);
          else this.connecting = [intent.peer, inline.within];
        }
        this.cause = other;
        break;
      }
      default:
        break;
    }
  }

  /** A connect is refused only while P2P holds a connection to the peer. */
  actionRefused(_: Refusal, payload: Payload): void {
    const intent = payloadAs(payload, nodeP2p.actions)?.intent();
    if (intent?.kind !== "p2p.dial") return;
    const held = this.held.get(intent.peer);
    if (held === undefined || held.size === 0) {
      this.violations.push(`PeerId(${intent.peer}): a connect refused, holding none`);
    }
  }

  actionSettled(exec: Execution): void {
    const connecting = this.connecting;
    if (connecting !== undefined && connecting[1] === exec.meta.id) {
      this.connecting = undefined;
      this.violations.push(
        `PeerId(${connecting[0]}): asked to connect, holding none, and no dial went out`,
      );
    }
  }

  effectStart(_: Execution, payload: Payload): void {
    const effect = payloadAs(payload, nodeP2p.effects);
    if (effect === undefined) return;
    switch (effect.kind) {
      case "p2p.dial": {
        const { peer, dial } = effect;
        // A dial replacing one still out would close the other's connection
        // when it came.
        if (this.awaited.has(peer)) {
          this.violations.push(`PeerId(${peer}): dialed while a dial was still out`);
        }
        this.awaited.set(peer, dial);
        this.#owe(peer);
        if (this.connecting !== undefined && this.connecting[0] === peer)
          this.connecting = undefined;
        break;
      }
      case "p2p.send":
        if (effect.message.kind === "request") {
          this.lastRequest.set(effect.peer, [effect.connection, effect.message.wire]);
        }
        break;
      case "p2p.close": {
        const { peer, connection } = effect;
        const cause = this.cause;
        let allowed = false;
        if (cause.kind === "disconnect") {
          allowed = cause.peer === peer;
        } else if (cause.kind === "transport" && cause.event.kind === "p2p.send_failed") {
          allowed = cause.event.peer === peer && cause.event.connection === connection;
        } else if (cause.kind === "transport" && cause.event.kind === "p2p.connected") {
          // The arriving connection only: a cancelled dial's, or any past the
          // limit (the dial's answer, or one the peer opened, is kept below
          // it).
          const held = this.held.get(peer);
          const others = held === undefined ? 0 : held.size - 1;
          const cancelled = cause.event.dial !== undefined && !this.#isAnswering(peer, connection);
          allowed =
            cause.event.peer === peer &&
            cause.event.connection === connection &&
            (cancelled || others >= maxConnections);
        }
        if (!allowed) {
          this.violations.push(`PeerId(${peer}): closed ConnectionId(${connection}) for no reason`);
        }
        this.#heldOf(peer).delete(connection);
        break;
      }
      default:
        break;
    }
  }
}

export type TestNode = Node<NodeState, NodeServices>;

/**
 * Check 8, once quiet: both ends hold every link that is up, each by its own
 * number, and no node holds a connection whose link is down, or is still
 * dialing; each node's last readiness report of a peer is whether it is
 * ready; and no dial is left whose ending it was never told.
 */
export function linksAgree(
  net: Net,
  all: readonly TestNode[],
  ids: readonly PeerId[],
  causes: readonly Causes[],
): void {
  for (const link of net.links.values()) {
    if (!link.up) continue;
    for (const [node, number] of link.ends) {
      const [peer] = otherEnd(link, node);
      const i = ids.indexOf(node);
      if (!holdsConnection((all[i] as TestNode).state.p2p, peer, number)) {
        fail(
          "links agree: an end up not held",
          `PeerId(${node}) does not hold ConnectionId(${number}) with PeerId(${peer}), which is up`,
        );
      }
    }
  }
  ids.forEach((me, i) => {
    const p2p = (all[i] as TestNode).state.p2p;
    for (const peer of ids) {
      if (peer === me) continue;
      for (const connection of connections(p2p, peer)) {
        const link = net.linkOf(me, connection);
        const on = link === undefined ? undefined : net.links.get(link);
        const up = on?.up === true && numberAt(on, me) === connection;
        if (!up) {
          fail(
            "links agree: a connection held down",
            `PeerId(${me}) holds ConnectionId(${connection}) with PeerId(${peer}), which is down`,
          );
        }
      }
      if (isDialing(p2p, peer)) {
        fail("links agree: still dialing", `PeerId(${me}) is still dialing PeerId(${peer})`);
      }
      const reported = (causes[i] as Causes).reported.get(peer);
      if (reported?.[1] ?? false) {
        fail(
          "links agree: a dial never told",
          `PeerId(${me}) dialed PeerId(${peer}) and was never told how it ended`,
        );
      }
      const told = reported?.[0] ?? false;
      if (told !== isReady(p2p, peer)) {
        fail(
          "links agree: the last report",
          `PeerId(${me}) was last told PeerId(${peer}) ready ${told}; it is ready ${isReady(p2p, peer)}`,
        );
      }
    }
  });
}

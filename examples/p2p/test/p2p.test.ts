// The component on its own, for messages of the test's choosing: what a
// parent can build and read, and the Intents' first transitions run alone
// under a Harness. Its contracts with a parent, a transport and a timer are
// the node's tests (examples/p2p-node/test/contracts.test.ts).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Debug, Harness, RequestId } from "causet";
import {
  Allocated,
  correlation,
  type DialId,
  dialing,
  emptyP2pState,
  isDialing,
  isReady,
  makeP2p,
  P2pAction,
  type P2pState,
  peerId,
} from "../src/index.ts";

// Requests and responses of the test's own types: P2P names neither.
const p2p = makeP2p<string, number>();
const peer = peerId(7);

describe("the component alone", () => {
  test("each instantiation has descriptors of its own", () => {
    const other = makeP2p<string, number>();
    assert.notEqual(other.transportEvent, p2p.transportEvent);
    assert.notEqual(other.actions, p2p.actions);
    assert.equal(p2p.component.name, "p2p");
  });

  test("a parent builds an Action from an Intent, and reads only the Intent back", () => {
    const action = P2pAction.of<string, number>({ kind: "p2p.dial", peer });
    assert.deepEqual(action.intent(), { kind: "p2p.dial", peer });
    assert.equal(action.transport(), undefined);
    assert.equal(p2p.actions.kind(action), "p2p.dial");
    assert.equal(p2p.actions.debug(action), "P2pAction(Intent(Dial { peer: 7 }))");
  });

  test("a dial is allocated once, and kept while it is out", () => {
    const h = new Harness({ session: 3 });
    const dial = P2pAction.of<string, number>({ kind: "p2p.dial", peer });
    const first = h.reduce(p2p.component, emptyP2pState<string>(), dial);
    assert.equal(first.emissions.length, 1);
    const asked = first.emissions[0];
    assert.ok(asked?.kind === "effect" && asked.effect.kind === "p2p.dial");
    const out = asked.effect.dial;
    assert.ok(isDialing(first.state, peer));
    assert.ok(dialing(first.state, peer)?.equals(out));
    assert.equal(
      Debug.debugValue(out),
      "DialId(RequestId { session: SessionId(3), execution: ExecutionId(1), index: 0 })",
    );

    // Dialing again keeps the dial out and asks nothing of the transport.
    assert.ok(h.isEnabled(p2p.component, first.state, dial));
    const again = h.reduce(p2p.component, first.state, dial);
    assert.equal(again.emissions.length, 0);
    assert.ok(dialing(again.state, peer)?.equals(out));
  });

  test("a disconnect cancels the dial, and reports the peer gone", () => {
    const h = new Harness();
    const dialed = h.reduce(
      p2p.component,
      emptyP2pState<string>(),
      P2pAction.of({ kind: "p2p.dial", peer }),
    );
    const disconnect = P2pAction.of<string, number>({ kind: "p2p.disconnect", peer });
    const gone = h.reduce(p2p.component, dialed.state, disconnect);
    assert.equal(dialing(gone.state, peer), undefined);
    assert.deepEqual(gone.emissions, [
      { kind: "output", output: { kind: "p2p.peer_disconnected", peer } },
    ]);
    // Nothing is left to disconnect.
    assert.ok(!h.isEnabled(p2p.component, gone.state, disconnect));
  });

  test("a request is refused while the peer holds no connection", () => {
    const h = new Harness();
    const state: P2pState<string> = emptyP2pState();
    const request = P2pAction.of<string, number>({
      kind: "p2p.rpc_request",
      peer,
      correlation: correlation(0),
      request: "tea",
    });
    assert.ok(!isReady(state, peer));
    assert.ok(!h.isEnabled(p2p.component, state, request));
  });

  test("identities compare by the request behind them", () => {
    const h = new Harness();
    const dial = P2pAction.of<string, number>({ kind: "p2p.dial", peer });
    const a = dialing(h.reduce(p2p.component, emptyP2pState<string>(), dial).state, peer);
    const b = dialing(h.reduce(p2p.component, emptyP2pState<string>(), dial).state, peer);
    assert.ok(a !== undefined && b !== undefined);
    assert.ok(!a.equals(b), "two executions, two dials");
    assert.ok(a.equals(a));
    assert.ok(Allocated.compare(a, b) < 0, "ordered as they were made");
  });
});

// The Rust port's compile_fail doc tests: the parent cannot make the
// identities P2P allocates, nor an internal transition, nor take one
// identity for another. `tsc -b` checks that each marked line fails; the
// function never runs.
export function theParentCannotForgeWhatP2pMakes(dial: DialId): void {
  const request = new RequestId(1, 1, 0);
  // @ts-expect-error: only P2P allocates a request's identity.
  new Allocated("RpcId", request);
  // @ts-expect-error: only P2P allocates a dial's identity.
  new Allocated("DialId", request);
  // @ts-expect-error: only P2P allocates an inbound request's identity.
  new Allocated("InboundId", request);
  // @ts-expect-error: a parent builds an Action only from an Intent.
  new P2pAction({ kind: "timer", request });
  // @ts-expect-error: a dial's identity is not a request's.
  const rpc: Allocated<"RpcId"> = dial;
  void rpc;
}

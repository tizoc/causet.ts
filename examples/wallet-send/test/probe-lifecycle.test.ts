// Partial-ledger sync's probe lifecycle and wallet-spend hydration, step by
// step: a probe that hydrates a send, the identities that make stale reports
// inert, disconnects, admission, and waiting for the wallet.

import assert from "node:assert/strict";
import { test } from "node:test";
import { RequestId } from "causet";
import {
  ANSWER_TIMEOUT,
  type Job,
  type Ledger,
  linkEvent,
  type PeerAnswer,
  type ProbeRequest,
  type ProvedItem,
  REQUEST_TIMEOUT,
  RETRY_COOLDOWN,
  rejected,
  requestKey,
  type Stage,
  verifyResponse,
} from "../src/index.ts";
import {
  connect,
  deliverAll,
  type Fixture,
  fixture,
  learn,
  ledgerOf,
  page,
  reachHydration,
  request,
  rpcId,
  secondRpcId,
  stateWithPendingRequest,
  tip,
} from "./common.ts";

function setup(amounts: readonly number[]): readonly [Fixture, Ledger] {
  const f = fixture(stateWithPendingRequest());
  const ledger = ledgerOf(amounts);
  tip(f, ledger);
  learn(f, ledger);
  connect(f, 1, ledger.root());
  return [f, ledger];
}

/** What an honest peer answers. */
function honest(ledger: Ledger, probe: ProbeRequest): PeerAnswer {
  const items: ProvedItem[] = probe.items.map((item) => ({
    index: item.index,
    utxo: ledger.get(item.index),
    proof: ledger.prove(item.index),
  }));
  return { kind: "data", response: { root: probe.root, items } };
}

/** A Service's answer went into the node's bus. */
function sent(r: { readonly ok: boolean }): void {
  assert.ok(r.ok, "the answer was sent");
}

/** Answers the oldest probe sent, and delivers. */
function answer(f: Fixture, answerFor: (probe: ProbeRequest) => PeerAnswer): void {
  const send = f.rec.sends.shift();
  assert.ok(send);
  const [peer, requestId, probe] = send.request;
  sent(
    send.reply.trySendAsWorker({ kind: "peers.answer", peer, requestId, answer: answerFor(probe) }),
  );
  deliverAll(f);
}

/** Verifies the oldest response asked, as the verifier would, and delivers. */
function verify(f: Fixture): void {
  const ask = f.rec.verifies.shift();
  assert.ok(ask);
  const v = ask.request;
  sent(
    ask.reply.trySendAsWorker({
      kind: "ledger.verified",
      job: v.job,
      peer: v.peer,
      requestId: v.requestId,
      request: v.request,
      result: verifyResponse(v.request, v.response),
    }),
  );
  deliverAll(f);
}

function ackCache(f: Fixture, ok: boolean): void {
  const store = f.rec.cacheStores.shift();
  assert.ok(store);
  const [rpc, query, root] = store.request;
  sent(store.reply.trySendAsWorker({ kind: "ledger.cache_stored", rpcId: rpc, query, root, ok }));
  deliverAll(f);
}

function ackPartial(f: Fixture, ok: boolean): void {
  const store = f.rec.partialStores.shift();
  assert.ok(store);
  const [rpc, query, root] = store.request;
  sent(store.reply.trySendAsWorker({ kind: "ledger.partial_stored", rpcId: rpc, query, root, ok }));
  deliverAll(f);
}

const stage = (f: Fixture): Stage | undefined => f.node.state.ledger.hydrations.get(rpcId)?.stage;

function error(f: Fixture, index = 0): string {
  return f.rec.responses[index]?.[1].error ?? "";
}

test("a probe hydrates the send, which is tried again once both stores are done", () => {
  for (const cacheFirst of [false, true]) {
    const [f, ledger] = setup([30, 20]);
    reachHydration(f);
    // The newest leaf covers the amount.
    const asked = f.rec.sends[0]?.request;
    assert.ok(asked);
    assert.equal(asked[0], 1);
    assert.deepEqual(
      asked[2].items.map((item) => item.index),
      [1],
    );

    answer(f, (probe) => honest(ledger, probe));
    verify(f);
    assert.equal(stage(f)?.kind, "storing");
    assert.deepEqual(f.rec.partialStores[0]?.request[3], [[1, ledger.get(1)]]);

    // Not before both stores are done, in either order.
    if (cacheFirst) ackCache(f, true);
    else ackPartial(f, true);
    assert.equal(f.rec.collects.length, 1);
    if (cacheFirst) ackPartial(f, true);
    else ackCache(f, true);
    assert.equal(f.rec.collects.length, 2, "tried again");
    assert.ok(f.node.state.deadlines.isEmpty());

    // One probe per send: still short of funds, it is rejected.
    const next = f.rec.collects[1]?.request;
    assert.ok(next);
    f.node.dispatch(f.wallet, {
      kind: "wallet_send.persisted_page",
      request: next,
      result: page(next, [], 0, 0, true),
    });
    assert.equal(f.rec.sends.length, 0);
    assert.equal(f.rec.responses.length, 1);
    assert.match(error(f), /insufficient/);
  }
});

test("a store failure rejects the send", () => {
  const [f, ledger] = setup([30]);
  reachHydration(f);
  answer(f, (probe) => honest(ledger, probe));
  verify(f);
  ackCache(f, false);
  assert.deepEqual(f.rec.responses, [
    [rpcId, rejected("hydration: storing the wallet cache failed")],
  ]);
  // The other store's acknowledgement, late, changes nothing.
  ackPartial(f, true);
  assert.equal(f.rec.collects.length, 1);
});

test("a forgotten hydration's probe cannot finish its replacement", () => {
  const [f, ledger] = setup([30]);
  connect(f, 2, ledger.root());
  reachHydration(f);
  f.node.dispatch(f.mount, { kind: "node.cancel", rpcId });
  assert.ok(f.node.state.ledger.forgotten(rpcId));

  // The replacement probes the other peer: the first still has its job.
  reachHydration(f);
  assert.equal(f.rec.sends[1]?.request[0], 2);
  const probing = stage(f);
  assert.ok(probing?.kind === "probing", "probing");

  // The first probe fails, late: its result reaches no hydration.
  answer(f, () => ({ kind: "unavailable" }));
  assert.deepEqual(f.rec.responses, []);
  assert.deepEqual(stage(f), probing);
  assert.equal(f.node.state.ledger.jobs.size, 1);
});

test("another start waits for the probe", () => {
  const [f] = setup([30]);
  connect(f, 2, f.node.state.chainRoot);
  reachHydration(f);
  assert.equal(f.node.dispatch(f.wallet, { kind: "wallet_send.start", rpcId }), "disabled");
  assert.equal(f.rec.collects.length, 1);
  assert.equal(f.rec.sends.length, 1, "one probe out at a time");
});

test("a probe times out and its late answer changes nothing", () => {
  const [f, ledger] = setup([30]);
  reachHydration(f);
  f.clock.advance(REQUEST_TIMEOUT);
  f.node.fireTimers();
  deliverAll(f);
  assert.deepEqual(f.rec.responses, [[rpcId, rejected("hydration probe failed: Timeout")]]);
  assert.equal(f.node.state.peers.outstanding.size, 0);

  answer(f, (probe) => honest(ledger, probe));
  assert.equal(f.rec.verifies.length, 0, "dropped by the network layer");
  assert.equal(f.rec.responses.length, 1);
});

test("a disconnect fails a pending probe", () => {
  const [f] = setup([30]);
  reachHydration(f);
  f.node.dispatch(f.peers, { kind: "peers.disconnected", peer: 1 });
  assert.deepEqual(f.rec.responses, [[rpcId, rejected("hydration probe failed: Disconnected")]]);
  assert.equal(f.node.state.ledger.jobs.size, 0);
});

test("a disconnect keeps a probe being verified", () => {
  const [f, ledger] = setup([30]);
  reachHydration(f);
  answer(f, (probe) => honest(ledger, probe));
  const link = f.node.sink.trySendToAsWorker(f.peers, linkEvent, {
    kind: "peers.disconnected",
    peer: 1,
  });
  assert.ok(link.ok);
  deliverAll(f);
  assert.equal(f.node.state.ledger.jobs.size, 1, "kept");
  verify(f);
  assert.equal(f.node.state.ledger.jobs.size, 0);
  assert.equal(stage(f)?.kind, "storing");
  assert.deepEqual(f.rec.responses, []);
});

test("a verification for another exchange ends the job", () => {
  const [f, ledger] = setup([30]);
  reachHydration(f);
  answer(f, (probe) => honest(ledger, probe));
  const ask = f.rec.verifies.shift();
  assert.ok(ask);
  const v = ask.request;
  const other = new RequestId(v.requestId.session, v.requestId.execution, v.requestId.index + 100);
  sent(
    ask.reply.trySendAsWorker({
      kind: "ledger.verified",
      job: v.job,
      peer: v.peer,
      requestId: other,
      request: v.request,
      result: verifyResponse(v.request, v.response),
    }),
  );
  deliverAll(f);
  assert.equal(f.node.state.ledger.jobs.size, 0);
  assert.match(error(f), /Mismatch/);
  assert.equal(f.rec.cacheStores.length, 0);
});

test("an answer that does not cover the request is not verified", () => {
  const [f, ledger] = setup([30]);
  reachHydration(f);
  answer(f, (probe) => {
    const a = honest(ledger, probe);
    assert.ok(a.kind === "data");
    const first = a.response.items[0];
    assert.ok(first);
    return { kind: "data", response: { ...a.response, items: [...a.response.items, first] } };
  });
  assert.equal(f.rec.verifies.length, 0);
  assert.match(error(f), /twice/);
});

test("a bad proof rejects the send and stores nothing", () => {
  const [f, ledger] = setup([30]);
  reachHydration(f);
  answer(f, (probe) => {
    const a = honest(ledger, probe);
    assert.ok(a.kind === "data");
    const [first, ...rest] = a.response.items;
    assert.ok(first?.utxo);
    const altered = { ...first, utxo: { ...first.utxo, amount: first.utxo.amount + 1_000 } };
    return { kind: "data", response: { ...a.response, items: [altered, ...rest] } };
  });
  verify(f);
  assert.match(error(f), /BadProof/);
  assert.equal(f.rec.partialStores.length, 0);
  assert.equal(f.node.state.ledger.checked().length, 0);
});

test("a probe over capacity waits and the send is tried again", () => {
  const state = stateWithPendingRequest();
  const ledger = ledgerOf([30]);
  // Four probes already in flight, to other peers.
  const ledgerState = state.ledger.clone();
  for (let n = 0; n < 4; n++) {
    const job: Job = {
      id: new RequestId(9, 9, n),
      target: { kind: "spend_hydration", rpcId: 100 + n },
      peer: 10 + n,
      request: { root: ledger.root(), items: [] },
      phase: { kind: "init" },
    };
    ledgerState.jobs.set(requestKey(job.id), job);
  }
  const f = fixture({ ...state, ledger: ledgerState });
  tip(f, ledger);
  learn(f, ledger);
  connect(f, 1, ledger.root());
  reachHydration(f);
  assert.equal(f.rec.sends.length, 0);
  assert.equal(stage(f)?.kind, "waiting");
  assert.ok(!f.node.state.ledger.attempted.has(rpcId));

  f.clock.advance(RETRY_COOLDOWN);
  f.node.fireTimers();
  deliverAll(f);
  assert.equal(f.rec.collects.length, 2, "tried again");
  assert.deepEqual(f.rec.responses, []);
});

test("an unseeded wallet waits and a seeded one rejects", () => {
  const f = fixture(stateWithPendingRequest());
  reachHydration(f);
  assert.equal(stage(f)?.kind, "waiting");
  assert.deepEqual(f.rec.responses, []);
  f.clock.advance(RETRY_COOLDOWN);
  f.node.fireTimers();
  deliverAll(f);
  assert.equal(f.rec.collects.length, 2, "tried again");

  f.node.dispatch(f.ledger, { kind: "ledger.seeded" });
  const next = f.rec.collects[1]?.request;
  assert.ok(next);
  f.node.dispatch(f.wallet, {
    kind: "wallet_send.persisted_page",
    request: next,
    result: page(next, [], 0, 0, true),
  });
  assert.match(error(f), /insufficient/);
  assert.ok(f.node.state.ledger.forgotten(rpcId));
  assert.ok(f.node.state.deadlines.isEmpty());
  assert.deepEqual(f.node.state.walletSend.awaited(), []);
});

// Regression: a store acknowledgement names its hydration. One of a
// hydration cancelled since cannot end the one that replaced it, at the same
// RPC and root.
test("an old store acknowledgement cannot end the replacement", () => {
  const [f, ledger] = setup([30, 20]);
  reachHydration(f);
  answer(f, (probe) => honest(ledger, probe));
  verify(f);
  const obsolete = f.rec.cacheStores.shift();
  assert.ok(obsolete);
  const firstQuery = f.node.state.ledger.hydrationQuery(rpcId);
  assert.ok(firstQuery);

  f.node.dispatch(f.mount, { kind: "node.cancel", rpcId });
  reachHydration(f);
  answer(f, (probe) => honest(ledger, probe));
  verify(f);
  const currentQuery = f.node.state.ledger.hydrationQuery(rpcId);
  assert.ok(currentQuery);
  assert.ok(!firstQuery.equals(currentQuery));
  assert.equal(stage(f)?.kind, "storing");

  const [rpc, query, root] = obsolete.request;
  sent(
    obsolete.reply.trySendAsWorker({
      kind: "ledger.cache_stored",
      rpcId: rpc,
      query,
      root,
      ok: false,
    }),
  );
  deliverAll(f);
  assert.deepEqual(f.rec.responses, []);
  assert.ok(f.node.state.ledger.hydrationQuery(rpc)?.equals(currentQuery));
});

// Regression: a verification whose answer is lost does not hold its peer
// once the send has ended.
test("a lost verification does not hold its peer after the send ends", () => {
  const [f, ledger] = setup([30]);
  reachHydration(f);
  answer(f, (probe) => honest(ledger, probe));
  assert.equal(f.node.state.ledger.jobList()[0]?.phase.kind, "verify_pending");

  // The verifier never answers; the send times out.
  f.clock.advance(ANSWER_TIMEOUT);
  f.node.fireTimers();
  deliverAll(f);
  assert.equal(f.rec.responses.length, 1);
  assert.equal(f.node.state.ledger.hydrations.size, 0);
  assert.equal(f.node.state.ledger.jobs.size, 0);
});

// Regression: a leaf found is not held as checked until the partial store
// has it, so a failed write leaves it for a later send to probe.
test("a failed partial write can be probed again", () => {
  const [f, ledger] = setup([30]);
  reachHydration(f);
  answer(f, (probe) => honest(ledger, probe));
  verify(f);
  ackCache(f, true);
  ackPartial(f, false);
  assert.equal(f.rec.responses.length, 1);
  assert.equal(f.node.state.ledger.checked().length, 0);

  f.node.dispatch(f.mount, { kind: "node.send", rpcId: secondRpcId, req: request() });
  const next = f.rec.collects.at(-1)?.request;
  assert.ok(next);
  f.node.dispatch(f.wallet, {
    kind: "wallet_send.persisted_page",
    request: next,
    result: page(next, [], 0, 0, true),
  });
  assert.equal(f.rec.responses.length, 1);
  assert.equal(f.rec.sends.length, 1, "probed again at the same root");
});

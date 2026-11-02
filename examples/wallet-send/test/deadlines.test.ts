// A send waits for each answer at most `ANSWER_TIMEOUT`: past it, the send
// gives up and is answered, and a late answer changes nothing. An answer in
// time leaves its deadline to fire stale.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER_TIMEOUT, type ProveRequest, rejected, type SubmittedTx } from "../src/index.ts";
import {
  deliverAll,
  type Fixture,
  fixture,
  owner,
  page,
  rpcId,
  secondRpcId,
  stateWithPendingRequest,
  walletUtxo,
} from "./common.ts";

const emptyTx: SubmittedTx = { hash: 1, inputs: [], outputs: [] };

/** Starts the send and answers its page, so it waits for its proof. */
function waitingForTheProof(f: Fixture): ProveRequest {
  f.node.dispatch(f.mount, { kind: "node.start", rpcId });
  const collect = f.rec.collects[0];
  assert.ok(collect);
  const request = collect.request;
  const [c, utxo] = walletUtxo(10, 1);
  f.node.dispatch(f.mount, {
    kind: "node.persisted_page",
    request,
    result: page(request, [[c, utxo]], 1, 1, true),
  });
  const prove = f.rec.proves[0];
  assert.ok(prove);
  return prove.request;
}

test("a lost proof times out and a late one changes nothing", () => {
  const f = fixture(stateWithPendingRequest());
  const prove = waitingForTheProof(f);

  f.clock.advance(ANSWER_TIMEOUT);
  assert.equal(f.node.fireTimers(), 2, "the page's deadline, stale, and the proof's");
  deliverAll(f);
  assert.deepEqual(f.rec.responses, [[rpcId, rejected("timed out waiting for an answer")]]);
  assert.ok(!f.node.state.walletSend.hasWork(rpcId));
  assert.ok(f.node.state.walletSend.ownerIsAvailable(secondRpcId, owner));
  assert.ok(f.node.state.deadlines.isEmpty());

  const late = {
    kind: "node.proved",
    requestId: prove.requestId,
    rpcId,
    result: { ok: true, tx: emptyTx },
  } as const;
  assert.equal(f.node.dispatch(f.mount, late), "disabled");
  assert.equal(f.rec.responses.length, 1);
});

test("an answer in time leaves its deadline to fire stale", () => {
  const f = fixture(stateWithPendingRequest());
  const prove = waitingForTheProof(f);
  f.node.dispatch(f.mount, {
    kind: "node.proved",
    requestId: prove.requestId,
    rpcId,
    result: { ok: true, tx: emptyTx },
  });
  assert.equal(f.rec.responses.length, 1, "queued");

  f.clock.advance(ANSWER_TIMEOUT);
  f.node.fireTimers();
  deliverAll(f);
  assert.equal(f.rec.responses.length, 1, "no second answer");
  assert.ok(f.rec.responses[0]?.[1].queued);
});

test("a cancelled attempt's deadline cannot end its replacement", () => {
  const f = fixture(stateWithPendingRequest());
  f.node.dispatch(f.mount, { kind: "node.start", rpcId });
  assert.equal(f.rec.collects.length, 1);

  // Halfway through the timeout, the attempt is cancelled and replaced.
  f.clock.advance(ANSWER_TIMEOUT / 2);
  f.node.dispatch(f.mount, { kind: "node.cancel", rpcId });
  f.node.dispatch(f.mount, { kind: "node.start", rpcId });
  assert.equal(f.rec.collects.length, 2);

  // The cancelled attempt's deadline passes: the replacement goes on.
  f.clock.advance(ANSWER_TIMEOUT / 2);
  f.node.fireTimers();
  deliverAll(f);
  assert.deepEqual(f.rec.responses, []);
  const replacement = f.rec.collects[1];
  assert.ok(replacement);
  assert.ok(f.node.state.walletSend.isCollectingPersisted(replacement.request));

  // Its own deadline still holds.
  f.clock.advance(ANSWER_TIMEOUT / 2);
  f.node.fireTimers();
  deliverAll(f);
  assert.equal(f.rec.responses.length, 1);
});

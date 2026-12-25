// Wallet send's transitions, one scenario per test: paging, stale pins,
// mempool spends and outputs, round-robin mempool scans, cancellation, late
// results and rejections. Where a test needs the world to change (the
// mempool alone moving to a new tip, an RPC dropped unanswered), it
// dispatches a world Action (`node.mempool_tip`, `node.rpc_gone`): a Store
// has no back door into its State.

import assert from "node:assert/strict";
import { test } from "node:test";
import { RequestId } from "causet";
import {
  type CollectRequest,
  type Commitment,
  commitment,
  MEMPOOL_MAX_SCAN_POSITIONS,
  type NodeState,
  type PageResult,
  type ProveRequest,
  type RpcId,
  rejected,
  type SubmittedTx,
  type Utxo,
  WalletSendState,
} from "../src/index.ts";
import {
  collectRequest,
  type Fixture,
  fixture,
  owner,
  page,
  ROOT,
  requestFor,
  rpcId,
  secondOwner,
  secondRpcId,
  stateWithPendingRequest,
  walletUtxo,
  walletUtxoFor,
} from "./common.ts";

const start = (f: Fixture, rpc: RpcId) =>
  f.node.dispatch(f.wallet, { kind: "wallet_send.start", rpcId: rpc });

const persisted = (f: Fixture, request: CollectRequest, result: PageResult) =>
  f.node.dispatch(f.wallet, { kind: "wallet_send.persisted_page", request, result });

function lastProve(f: Fixture): ProveRequest | undefined {
  const last = f.rec.asked.at(-1);
  return last?.kind === "prove" ? last.request : undefined;
}

function expectProve(f: Fixture): ProveRequest {
  const prove = lastProve(f);
  assert.ok(prove, "proving starts");
  return prove;
}

const commitments = (utxos: ReadonlyArray<readonly [Commitment, Utxo]>): Commitment[] =>
  utxos.map(([c]) => c);

/** The State saved and read back, as a node that restarts from storage would. */
const roundtrip = (state: WalletSendState): WalletSendState =>
  WalletSendState.fromJSON(JSON.stringify(state));

test("bounded chunks preserve split funds across pages", () => {
  const f = fixture(stateWithPendingRequest());
  assert.equal(start(f, rpcId), "executed");
  const first = collectRequest(f.rec.asked, 0);
  assert.deepEqual([first.chunkSeq, first.nextIndex, first.anchorRoot], [0, 0, ROOT]);
  assert.ok(f.node.state.walletSend.isCollectingPersisted(first));

  const wrong = { ...first, chunkSeq: 99 };
  assert.equal(persisted(f, wrong, page(wrong, [], 0, 0, true)), "disabled");
  assert.equal(f.rec.asked.length, 1);

  const [earlyCommitment, early] = walletUtxo(4, 2);
  assert.equal(
    persisted(f, first, page(first, [[earlyCommitment, early]], 2, 1, false)),
    "executed",
  );
  const second = collectRequest(f.rec.asked, 1);
  assert.ok(second.requestId.equals(first.requestId));
  assert.deepEqual([second.chunkSeq, second.nextIndex], [1, 1]);

  const [laterCommitment, later] = walletUtxo(6, 3);
  assert.equal(
    persisted(f, second, page(second, [[laterCommitment, later]], 2, 2, true)),
    "executed",
  );
  assert.equal(f.rec.asked.length, 3);
  const prove = expectProve(f);
  assert.ok(prove.requestId.equals(first.requestId));
  assert.deepEqual(commitments(prove.availableUtxos), [laterCommitment, earlyCommitment]);
  assert.ok(f.node.state.walletSend.isProving(rpcId, first.requestId));
});

test("mempool generation change restarts with a fresh request", () => {
  const f = fixture(stateWithPendingRequest());
  assert.equal(start(f, rpcId), "executed");
  const first = collectRequest(f.rec.asked, 0);
  f.node.dispatch(f.mount, { kind: "node.mempool_tip", tip: 9n });
  assert.equal(persisted(f, first, page(first, [], 0, 0, true)), "executed");

  const restarted = collectRequest(f.rec.asked, 1);
  assert.ok(RequestId.compare(restarted.requestId, first.requestId) > 0, "a fresh request");
  assert.equal(restarted.chunkSeq, 0);
  assert.ok(f.node.state.walletSend.isCollectingPersisted(restarted));
  assert.ok(!f.node.state.walletSend.ownerIsAvailable(secondRpcId, owner));
});

test("persisted spends are excluded and mempool outputs join selection", () => {
  const state = stateWithPendingRequest();
  const [spentCommitment, spent] = walletUtxo(11, 20);
  const [retainedCommitment, retained] = walletUtxo(20, 21);
  const [createdCommitment, created] = walletUtxo(12, 22);
  const f = fixture({ ...state, mempool: state.mempool.accept([spentCommitment], [created]) });

  assert.equal(start(f, rpcId), "executed");
  const request = collectRequest(f.rec.asked, 0);
  const result = page(
    request,
    [
      [spentCommitment, spent],
      [retainedCommitment, retained],
    ],
    2,
    2,
    true,
  );
  assert.equal(persisted(f, request, result), "executed");
  const prove = expectProve(f);
  assert.deepEqual(commitments(prove.availableUtxos), [retainedCommitment, createdCommitment]);
});

test("transfer selection continues across multiple mempool pages", () => {
  const state = stateWithPendingRequest();
  const outputs: Utxo[] = [];
  for (let nonce = 1; nonce <= 64; nonce++) outputs.push(walletUtxo(20, nonce)[1]);
  let winner: readonly [Commitment, Utxo] | undefined;
  for (let nonce = 65; nonce <= 255 && winner === undefined; nonce++) {
    const candidate = walletUtxo(10, nonce);
    const below = outputs.filter((utxo) => commitment(utxo) < candidate[0]).length;
    if (below >= MEMPOOL_MAX_SCAN_POSITIONS) winner = candidate;
  }
  assert.ok(winner, "a winner that sorts beyond the first mempool page");
  const winnerCommitment = winner[0];
  outputs.push(winner[1]);
  const f = fixture({ ...state, mempool: state.mempool.accept([], outputs) });

  assert.equal(start(f, rpcId), "executed");
  const request = collectRequest(f.rec.asked, 0);
  assert.equal(persisted(f, request, page(request, [], 0, 0, true)), "executed");
  assert.equal(f.rec.scans.length, 1);
  assert.equal(lastProve(f), undefined);

  // The continuation survives a save and a restore of State.
  const restored = roundtrip(f.node.state.walletSend);
  assert.deepEqual(
    restored.nextMempoolScanRequest(),
    f.node.state.walletSend.nextMempoolScanRequest(),
  );

  f.node.dispatch(f.mount, { kind: "node.check_timeouts" });
  assert.equal(f.rec.scans.length, 2);
  assert.equal(lastProve(f), undefined);

  f.node.dispatch(f.mount, { kind: "node.check_timeouts" });
  assert.equal(f.rec.scans.length, 3);
  const prove = expectProve(f);
  assert.equal(prove.availableUtxos.length, 65);
  assert.ok(prove.availableUtxos.some(([c]) => c === winnerCommitment));

  f.node.dispatch(f.mount, { kind: "node.check_timeouts" });
  assert.equal(f.rec.scans.length, 3);
});

test("concurrent mempool scans rotate after their immediate pages", () => {
  const state = stateWithPendingRequest();
  const first: Utxo[] = [];
  const second: Utxo[] = [];
  for (let nonce = 1; nonce <= 33; nonce++) {
    first.push(walletUtxoFor(owner, 20, nonce)[1]);
    second.push(walletUtxoFor(secondOwner, 20, nonce)[1]);
  }
  const rpc = new Map(state.rpc);
  rpc.set(secondRpcId, { req: requestFor(secondOwner), status: "pending" });
  const f = fixture({ ...state, rpc, mempool: state.mempool.accept([], first).accept([], second) });

  assert.equal(start(f, rpcId), "executed");
  const firstRequest = collectRequest(f.rec.asked, 0);
  assert.equal(persisted(f, firstRequest, page(firstRequest, [], 0, 0, true)), "executed");
  assert.equal(start(f, secondRpcId), "executed");
  const secondRequest = collectRequest(f.rec.asked, 1);
  assert.equal(persisted(f, secondRequest, page(secondRequest, [], 0, 0, true)), "executed");

  f.node.dispatch(f.mount, { kind: "node.check_timeouts" });
  f.node.dispatch(f.mount, { kind: "node.check_timeouts" });
  assert.deepEqual(f.rec.scans, [rpcId, secondRpcId, rpcId, secondRpcId]);
});

test("equal persisted and mempool candidates keep the persisted input", () => {
  const state = stateWithPendingRequest();
  const [persistedCommitment, persistedUtxo] = walletUtxo(10, 70);
  const f = fixture({ ...state, mempool: state.mempool.accept([], [walletUtxo(10, 71)[1]]) });

  assert.equal(start(f, rpcId), "executed");
  const request = collectRequest(f.rec.asked, 0);
  const result = page(request, [[persistedCommitment, persistedUtxo]], 1, 1, true);
  assert.equal(persisted(f, request, result), "executed");
  assert.equal(expectProve(f).availableUtxos[0]?.[0], persistedCommitment);
});

test("cancellation disables a late chunk without continuation", () => {
  const f = fixture(stateWithPendingRequest());
  assert.equal(start(f, rpcId), "executed");
  const request = collectRequest(f.rec.asked, 0);
  assert.equal(f.node.dispatch(f.mount, { kind: "node.cancel", rpcId }), "executed");
  assert.equal(persisted(f, request, page(request, [], 0, 0, true)), "disabled");
  assert.equal(f.rec.asked.length, 1);
  assert.ok(!f.node.state.walletSend.hasWork(rpcId));
});

test("current collecting state roundtrips", () => {
  const f = fixture(stateWithPendingRequest());
  assert.equal(start(f, rpcId), "executed");
  const request = collectRequest(f.rec.asked, 0);
  assert.ok(roundtrip(f.node.state.walletSend).isCollectingPersisted(request));
});

test("late prepared result clears correlation without dispatching children", () => {
  const f = fixture(stateWithPendingRequest());
  assert.equal(start(f, rpcId), "executed");
  const request = collectRequest(f.rec.asked, 0);
  const [c, utxo] = walletUtxo(10, 4);
  assert.equal(persisted(f, request, page(request, [[c, utxo]], 1, 1, true)), "executed");
  f.node.dispatch(f.mount, { kind: "node.rpc_gone", rpcId });
  const asked = f.rec.asked.length;
  const mempool = f.node.state.mempool;

  const tx: SubmittedTx = { hash: 1, inputs: [], outputs: [] };
  const proved = {
    kind: "wallet_send.proved",
    requestId: request.requestId,
    rpcId,
    result: { ok: true, tx },
  } as const;
  assert.equal(f.node.dispatch(f.wallet, proved), "executed");
  assert.ok(!f.node.state.walletSend.hasWork(rpcId));
  // The mempool is a value: unchanged, it is the same one.
  assert.equal(f.node.state.mempool, mempool);
  assert.equal(f.node.state.rpc.size, 0);
  assert.equal(f.rec.asked.length, asked);
  assert.deepEqual(f.rec.responses, []);
});

/** A node whose send is already waiting for hydration. */
function withHydrationBookkeeping(state: NodeState): NodeState {
  const rpc = new Map(state.rpc);
  const pending = rpc.get(rpcId);
  assert.ok(pending);
  rpc.set(rpcId, { ...pending, status: "syncing" });
  const ledger = state.ledger.clone();
  ledger.attempted.add(rpcId);
  const id = (index: number) => new RequestId(1, 1, index);
  ledger.hydrations.set(rpcId, {
    query: id(0),
    owner,
    anchorRoot: ROOT,
    stage: { kind: "waiting", retry: id(1) },
  });
  return { ...state, rpc, ledger };
}

test("start stage rejection forgets wallet spend hydration", () => {
  const f = fixture(withHydrationBookkeeping(stateWithPendingRequest()));
  assert.equal(start(f, rpcId), "executed");
  const request = collectRequest(f.rec.asked, 0);
  const [c, utxo] = walletUtxo(10, 80);
  assert.equal(persisted(f, request, page(request, [[c, utxo]], 1, 1, true)), "executed");
  assert.ok(f.node.state.walletSend.isProving(rpcId, request.requestId));

  const rejection = {
    kind: "wallet_send.proved",
    requestId: request.requestId,
    rpcId,
    result: { ok: false, error: "prover queue unavailable" },
  } as const;
  assert.equal(f.node.dispatch(f.wallet, rejection), "executed");
  assert.ok(f.node.state.ledger.forgotten(rpcId));
  assert.ok(!f.node.state.walletSend.hasWork(rpcId));
  assert.ok(!f.node.state.rpc.has(rpcId));
  assert.deepEqual(f.rec.responses, [[rpcId, rejected("prover queue unavailable")]]);
});

test("start plan rejection forgets wallet spend hydration", () => {
  const state = withHydrationBookkeeping(stateWithPendingRequest());
  const rpc = new Map(state.rpc);
  const pending = rpc.get(rpcId);
  assert.ok(pending);
  rpc.set(rpcId, { ...pending, req: { ...pending.req, amount: 0 } });
  const f = fixture({ ...state, rpc });

  assert.equal(start(f, rpcId), "executed");
  assert.ok(f.node.state.ledger.forgotten(rpcId));
  assert.ok(!f.node.state.walletSend.hasWork(rpcId));
  assert.ok(!f.node.state.rpc.has(rpcId));
  assert.equal(f.rec.responses.length, 1);
  assert.deepEqual(f.rec.asked, []);
});

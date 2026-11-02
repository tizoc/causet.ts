// The held bus (the Rust port's tests/held.rs, as the OCaml port has it):
// every accepted send waits until the test releases or discards it; a held
// send never fails for room, a release into a full worker lane does;
// closing the Store drops what is held.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approveUpTo,
  charged,
  empty,
  paymentsSlot,
  protocol,
  shopRoot,
} from "../src/guide/shop.ts";
import { heldBus } from "../src/hosting/index.ts";
import { ManualClock, RequestId, rootPath, Store, timerFired } from "../src/index.ts";
import { drainText, sendText } from "./support/downloads.ts";

function held(workerCapacity: number) {
  const p = protocol();
  const { sink, inbox, held } = heldBus(p, { workerCapacity, session: 9 });
  const store = Store.createOrThrow(p, {
    state: empty,
    services: { gateway: approveUpTo(100) },
    inbox,
    clock: new ManualClock(1_000),
  });
  const mount = p.resolveOrThrow(rootPath(shopRoot).child(paymentsSlot));
  return { store, sink, held, payments: mount };
}

type Held = ReturnType<typeof held>;

// A gateway's answer sent from outside the Store's run, which takes the worker lane.
function fromAWorker(f: Held, index: number): void {
  const request = new RequestId(9, 1, index);
  assert.equal(
    sendText(
      f.sink.trySendTo(f.payments, charged, { kind: "payments.charged", request, approved: true }),
    ),
    "Ok",
  );
}

const charge = (f: Held, amount: number): void => {
  f.store.dispatchOrThrow(f.payments, { kind: "payments.charge", amount });
};

test("held Events wait and are delivered in the order released", () => {
  const f = held(4);
  charge(f, 1);
  charge(f, 2);
  // Both answers are held, in send order, with where and what they answer.
  const list = f.held.list();
  assert.equal(list.length, 2);
  const [first, second] = list as [(typeof list)[0], (typeof list)[0]];
  assert.ok(first.id < second.id, "in send order");
  for (const e of list) {
    assert.deepEqual(
      [e.kind, e.path, e.event],
      ["payments.charged", "/payments", "payments.charged"],
    );
    assert.equal(e.lane, "store");
    assert.equal(e.session, 9);
    assert.notEqual(e.answers, undefined, "answers an Effect");
  }
  assert.equal(drainText(f.store.drainEvents(16)), "Ok 0", "nothing reaches a lane while held");
  // Released in the opposite order, they are delivered in that order.
  assert.deepEqual(f.held.release(second.id), { ok: true });
  assert.deepEqual(f.held.release(first.id), { ok: true });
  assert.deepEqual(f.held.release(first.id), { ok: false, error: "notHeld" });
  assert.equal(drainText(f.store.drainEvents(16)), "Ok 2");
  assert.deepEqual(f.store.state.payments.paid, [2, 1]);
});

test("a held send never fails for room, but a release into a full lane does", () => {
  const f = held(1);
  fromAWorker(f, 0);
  fromAWorker(f, 1); // past the lane's capacity, still accepted
  const list = f.held.list();
  assert.deepEqual(
    list.map((e) => e.lane),
    ["worker", "worker"],
  );
  const [first, second] = list as [(typeof list)[0], (typeof list)[0]];
  assert.deepEqual(f.held.release(first.id), { ok: true });
  assert.deepEqual(f.held.release(second.id), { ok: false, error: "full" });
  assert.equal(f.held.length, 1, "a refused release stays held");
  assert.equal(drainText(f.store.drainEvents(1)), "Ok 1");
  assert.deepEqual(f.held.release(second.id), { ok: true });
  assert.equal(drainText(f.store.drainEvents(16)), "Ok 1");
});

test("a discarded answer is lost; inspect reads without releasing", () => {
  const f = held(4);
  charge(f, 500);
  const list = f.held.list();
  assert.equal(list.length, 1);
  const answer = list[0] as (typeof list)[0];
  assert.equal(f.held.inspect(answer.id, charged)?.approved, false);
  assert.equal(f.held.inspect(answer.id, timerFired), undefined, "another Event type");
  assert.equal(f.held.length, 1, "still held");
  assert.ok(f.held.discard(answer.id));
  assert.ok(!f.held.discard(answer.id), "discarded once");
  assert.equal(drainText(f.store.drainEvents(16)), "Ok 0");
  assert.equal(
    f.store.state.payments.pending.size,
    1,
    "the request waits for an answer that never comes",
  );
});

test("closing the store drops what is held", () => {
  const f = held(4);
  fromAWorker(f, 0);
  const [answer] = f.held.list();
  assert.ok(answer);
  f.store.close();
  assert.ok(f.held.isEmpty());
  assert.deepEqual(f.held.release(answer.id), { ok: false, error: "closed" });
  const r = f.sink.trySendTo(f.payments, charged, {
    kind: "payments.charged",
    request: new RequestId(9, 1, 1),
    approved: true,
  });
  assert.ok(!r.ok && r.error.kind === "closed");
});

// A front send from a worker is held for the head of the worker lane, and
// released there only while the lane has room.
test("a front send from a worker is held for the head of the worker lane", () => {
  const f = held(1);
  const reply = f.sink.replyFor(f.payments, charged, 1);
  assert.ok(reply);
  fromAWorker(f, 0);
  assert.equal(
    sendText(
      reply.sendFront({
        kind: "payments.charged",
        request: new RequestId(9, 1, 1),
        approved: true,
      }),
    ),
    "Ok",
  );
  const list = f.held.list();
  assert.deepEqual(
    list.map((e) => [e.lane, e.front]),
    [
      ["worker", false],
      ["worker", true],
    ],
  );
  const [back, front] = list as [(typeof list)[0], (typeof list)[0]];
  assert.deepEqual(f.held.release(back.id), { ok: true });
  assert.deepEqual(f.held.release(front.id), { ok: false, error: "full" }, "its head included");
  assert.equal(drainText(f.store.drainEvents(1)), "Ok 1");
  assert.deepEqual(f.held.release(front.id), { ok: true });
  assert.equal(drainText(f.store.drainEvents(16)), "Ok 1");
});

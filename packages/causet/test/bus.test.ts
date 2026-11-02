// The Event bus's lanes (the Rust port's tests/bus.rs, as the OCaml port
// has them): the worker lane is bounded, a sender waiting for room is let in
// by the drain or told `closed` by the Store closing or faulting, an inbox
// belongs to one Store, and a front send takes the head of its lane.
//
// The other ports send "from a worker" on another thread. Here that is a
// send from the test's own code between root inputs; a send "from the
// Store's thread" is one made during the Store's run (`within`).

import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus, heldBus } from "../src/hosting/index.ts";
import { rootPath, Store } from "../src/index.ts";
import {
  app,
  aSlot,
  dispatchText,
  downloadEvents,
  drainText,
  emptyApp,
  fixture,
  inc,
  inline,
  protocol,
  pushed,
  sendText,
  within,
} from "./support/downloads.ts";

const show = downloadEvents.debug;

test("a waiting sender wakes when the store drains", async () => {
  const f = fixture(inline, 1);
  assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("first"))), "Ok");
  // The lane is full; this sender waits instead of failing.
  const started = performance.now();
  const waiting = f.sink.sendTimeoutTo(f.a, downloadEvents, pushed("second"), 10_000);
  assert.equal(drainText(f.store.drainEvents(1)), "Ok 1");
  assert.equal(sendText(await waiting), "Ok");
  const waited = performance.now() - started;
  assert.ok(waited < 5_000, `woken by the drain, not by the timeout (${waited} ms)`);
  assert.equal(drainText(f.store.drainEvents(16)), "Ok 1");
  assert.deepEqual(f.store.state.a.pushed, ["first", "second"]);
  f.store.close();
});

test("send_timeout gives up after its bound", async () => {
  const f = fixture(inline, 1);
  assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("first"))), "Ok");
  const started = performance.now();
  const result = await f.sink.sendTimeoutTo(f.a, downloadEvents, pushed("second"), 50);
  const waited = performance.now() - started;
  assert.equal(sendText(result, show), 'full Pushed { note: "second" }');
  // Timers may fire a millisecond early.
  assert.ok(waited >= 49, `gave up before its bound (${waited} ms)`);
  f.store.close();
});

test("closing the store wakes a waiting sender with closed", async () => {
  const f = fixture(inline, 1);
  assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("first"))), "Ok");
  const waiting = f.sink.sendTimeoutTo(f.a, downloadEvents, pushed("second"), 10_000);
  f.store.close();
  assert.equal(sendText(await waiting, show), 'closed Pushed { note: "second" }');
});

// One Store takes an inbox: a second is refused, and the first keeps its
// bus, its Events and its session.
test("an inbox belongs to one store", () => {
  const proto = protocol();
  const { sink, inbox } = eventBus(proto, { workerCapacity: 4 });
  const services = { downloads: inline };
  const first = Store.createOrThrow(proto, { state: emptyApp, services, inbox });
  assert.throws(
    () => Store.create(proto, { state: emptyApp, services, inbox }),
    /^Error: causet: this inbox already belongs to a Store$/,
  );
  const a = proto.resolveOrThrow(rootPath(app).child(aSlot));
  assert.equal(sendText(sink.trySendTo(a, downloadEvents, pushed("mine"))), "Ok");
  assert.equal(drainText(first.drainEvents(16)), "Ok 1");
  assert.deepEqual(first.state.a.pushed, ["mine"]);
  first.close();
});

// A faulted Store closes its bus at once, as `close` does: every later send
// fails with `closed`, through any route, and a sender waiting for room is
// told so.
test("a faulted store closes its bus", async () => {
  const f = fixture(inline, 1);
  f.store.dispatchOrThrow(f.counter, inc);
  within(f, () => {
    assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("store"))), "Ok");
  });
  assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("worker"))), "Ok");
  // The worker lane is full: this sender waits for room.
  const waiting = f.sink.sendTimeoutTo(f.a, downloadEvents, pushed("waiting"), 10_000);
  assert.equal(
    dispatchText(f.store.dispatchTo(f.a, { kind: "downloader.crash" })),
    "faulted: downloader crashed",
  );
  assert.equal(sendText(await waiting, show), 'closed Pushed { note: "waiting" }');
  const reply = f.sink.replyFor(f.a, downloadEvents, 1);
  assert.ok(reply);
  const closed = (name: string, r: ReturnType<typeof reply.trySend>): void => {
    assert.equal(sendText(r, show), `closed Pushed { note: ${JSON.stringify(name)} }`);
  };
  closed("sink", f.sink.trySendTo(f.a, downloadEvents, pushed("sink")));
  closed("sink as worker", f.sink.trySendToAsWorker(f.a, downloadEvents, pushed("sink as worker")));
  closed(
    "sink with a timeout",
    await f.sink.sendTimeoutTo(f.a, downloadEvents, pushed("sink with a timeout"), 1_000),
  );
  closed("reply", reply.trySend(pushed("reply")));
  closed("reply as worker", reply.trySendAsWorker(pushed("reply as worker")));
  closed("reply to the front", reply.sendFront(pushed("reply to the front")));
  closed("reply with a timeout", await reply.sendTimeout(pushed("reply with a timeout"), 1_000));
  assert.equal(drainText(f.store.drainEvents(16)), "faulted: downloader crashed");
  assert.deepEqual(f.store.state.a.pushed, [], "nothing queued ran");
});

// On a held bus, a fault drops what is held, as closing does.
test("a faulted store drops what its held bus holds", () => {
  const proto = protocol();
  const { sink, inbox, held } = heldBus(proto, { workerCapacity: 4, session: 1 });
  const store = Store.createOrThrow(proto, {
    state: emptyApp,
    services: { downloads: inline },
    inbox,
  });
  const a = proto.resolveOrThrow(rootPath(app).child(aSlot));
  store.dispatchOrThrow(a, {
    kind: "downloader.within",
    run: () => assert.equal(sendText(sink.trySendTo(a, downloadEvents, pushed("store"))), "Ok"),
  });
  assert.equal(sendText(sink.trySendTo(a, downloadEvents, pushed("worker"))), "Ok");
  const [first] = held.list();
  assert.ok(first);
  assert.deepEqual(
    held.list().map((e) => e.lane),
    ["store", "worker"],
  );
  assert.equal(
    dispatchText(store.dispatchTo(a, { kind: "downloader.crash" })),
    "faulted: downloader crashed",
  );
  assert.ok(held.isEmpty(), "nothing held");
  assert.deepEqual(held.release(first.id), { ok: false, error: "closed" });
  assert.equal(
    sendText(sink.trySendTo(a, downloadEvents, pushed("later")), show),
    'closed Pushed { note: "later" }',
  );
});

// A front send goes to the head of the lane it takes: the Store lane's
// during the Store's run, the worker lane's at any other time, where the
// lane's capacity bounds it and a full lane refuses it at once.
test("send_front takes the head of its lane", () => {
  const f = fixture(inline, 2);
  f.store.dispatchOrThrow(f.counter, inc);
  const reply = f.sink.replyFor(f.a, downloadEvents, 1);
  assert.ok(reply);
  assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("worker"))), "Ok");
  assert.equal(sendText(reply.sendFront(pushed("worker front"))), "Ok");
  // The worker lane is full, its head included.
  assert.equal(
    sendText(reply.sendFront(pushed("refused")), show),
    'full Pushed { note: "refused" }',
  );
  within(f, () => {
    assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("store"))), "Ok");
    assert.equal(sendText(reply.sendFront(pushed("store front"))), "Ok");
  });
  assert.equal(drainText(f.store.drainEvents(1)), "Ok 1");
  assert.equal(drainText(f.store.drainEvents(16)), "Ok 3");
  assert.deepEqual(
    f.store.state.a.pushed,
    ["store front", "store", "worker front", "worker"],
    "the Store lane, then the worker lane, each from its head",
  );
  // Draining made room: a front send from a worker fits again.
  assert.equal(sendText(reply.sendFront(pushed("room again"))), "Ok");
  f.store.close();
});

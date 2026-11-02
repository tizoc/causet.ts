import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus, heldBus } from "../src/hosting/index.ts";
import { rootPath, Store } from "../src/index.ts";
import {
  app,
  aSlot,
  downloadEvents,
  emptyApp,
  fixture,
  inline,
  protocol,
  pushed,
} from "./support/downloads.ts";

test("one persistent subscription coalesces bursts without consuming Events", () => {
  const f = fixture(inline, 4);
  const ready = f.store.readiness();
  let wakes = 0;
  const result = ready.subscribe(() => {
    wakes++;
  });
  assert.ok(result.ok);
  assert.equal(ready.current(), undefined);
  f.sink.trySendTo(f.a, downloadEvents, pushed("first"));
  f.sink.trySendTo(f.a, downloadEvents, pushed("second"));
  assert.equal(wakes, 1);
  assert.equal(ready.current(), "events");
  assert.deepEqual(f.store.state.a.pushed, []);
  f.store.drainEvents(1);
  f.sink.trySendTo(f.a, downloadEvents, pushed("still ready"));
  assert.equal(wakes, 1);
  f.store.drainEvents(4);
  f.sink.trySendTo(f.a, downloadEvents, pushed("next batch"));
  assert.equal(wakes, 2);
  f.store.close();
  assert.equal(wakes, 3);
  assert.equal(ready.current(), "closed");
  f.store.close();
  assert.equal(wakes, 3);
});

test("duplicate registration is explicit and cancellation cannot remove a replacement", () => {
  const f = fixture(inline, 2);
  const ready = f.store.readiness();
  const first = ready.subscribe(() => {});
  assert.ok(first.ok);
  assert.deepEqual(
    ready.subscribe(() => {}),
    { ok: false, error: "alreadySubscribed" },
  );
  first.subscription.cancel();
  let wakes = 0;
  const second = ready.subscribe(() => {
    wakes++;
  });
  assert.ok(second.ok);
  first.subscription.cancel();
  f.sink.trySendTo(f.a, downloadEvents, pushed("kept"));
  assert.equal(wakes, 1);
  second.subscription.cancel();
  second.subscription.cancel();
  f.store.close();
  assert.equal(wakes, 1);
});

test("registration with already-queued input notifies immediately", () => {
  const f = fixture(inline, 1);
  f.sink.trySendTo(f.a, downloadEvents, pushed("before"));
  let wakes = 0;
  const result = f.store.readiness().subscribe(() => {
    wakes++;
  });
  assert.ok(result.ok);
  assert.equal(wakes, 1);
  assert.deepEqual(f.store.state.a.pushed, []);
  result.subscription.cancel();
});

test("a notification's throw cannot fault the Store or lose input", () => {
  const f = fixture(inline, 0);
  const ready = f.store.readiness();
  let wakes = 0;
  const result = ready.subscribe(() => {
    assert.equal(ready.current(), "events");
    wakes++;
    throw new Error("bad notifier");
  });
  assert.ok(result.ok);
  f.store.dispatchOrThrow(f.a, { kind: "downloader.fetch", url: "ready" });
  assert.equal(wakes, 1);
  assert.equal(f.store.fault, undefined);
  assert.deepEqual(f.store.drainEvents(1), { ok: true, delivered: 1 });
  assert.deepEqual(f.store.state.a.done, [["ready", 5]]);
});

// A notification must not run the Store: one that does from inside the
// Store's own run (here a Service replying at once) is refused, and the
// refusal is ignored like any other throw. Nothing faults and nothing is
// lost: the reply waits, ready, for the driver's next turn.
test("a notification that runs the Store inline is refused and loses nothing", () => {
  const f = fixture(inline, 0);
  const ready = f.store.readiness();
  let refused: unknown;
  const result = ready.subscribe(() => {
    try {
      f.store.drainEvents(1);
    } catch (e) {
      refused = e;
      throw e;
    }
  });
  assert.ok(result.ok);
  f.store.dispatchOrThrow(f.a, { kind: "downloader.fetch", url: "inline" });
  assert.match(String(refused), /called from inside its own root input/);
  assert.equal(f.store.fault, undefined);
  assert.deepEqual(f.store.state.a.done, []);
  assert.equal(ready.current(), "events");
  assert.deepEqual(f.store.drainEvents(1), { ok: true, delivered: 1 });
  assert.deepEqual(f.store.state.a.done, [["inline", 6]]);
  result.subscription.cancel();
});

// A notification may schedule the host's turn with a promise. The promise
// is the host's: the bus never observes it, so a failure in the turn it
// runs reaches the host, rather than being absorbed as a refused hook's is.
test("a promise a notification returns is the host's, never observed", async () => {
  const f = fixture(inline, 4);
  const ready = f.store.readiness();
  let observed = 0;
  const notOurs = {
    // biome-ignore lint/suspicious/noThenProperty: a thenable that counts who observes it.
    then(): void {
      observed++;
    },
  };
  const first = ready.subscribe(() => notOurs as unknown as undefined);
  assert.ok(first.ok);
  f.sink.trySendTo(f.a, downloadEvents, pushed("noticed"));
  assert.equal(observed, 0);
  first.subscription.cancel();
  f.store.drainEvents(4);

  // A turn scheduled as a microtask runs, and drains.
  const second = ready.subscribe(() => Promise.resolve().then(() => f.store.drainEvents(4)));
  assert.ok(second.ok);
  f.sink.trySendTo(f.a, downloadEvents, pushed("drained by the host"));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(f.store.state.a.pushed, ["noticed", "drained by the host"]);
  second.subscription.cancel();
});

test("closed and faulted buses notify and permit an immediate closed subscription", () => {
  for (const fault of [false, true]) {
    const f = fixture(inline, 1);
    const ready = f.store.readiness();
    let wakes = 0;
    assert.ok(
      ready.subscribe(() => {
        wakes++;
      }).ok,
    );
    if (fault) assert.ok(!f.store.dispatchTo(f.a, { kind: "downloader.crash" }).ok);
    else f.store.close();
    assert.equal(wakes, 1);
    assert.equal(ready.current(), "closed");
    const next = ready.subscribe(() => {
      wakes++;
    });
    assert.ok(next.ok);
    assert.equal(wakes, 2);
    next.subscription.cancel();
  }
});

test("a refused inbox closes its readiness handle", () => {
  const bus = eventBus(protocol(), { workerCapacity: 1 });
  const ready = bus.inbox.readiness();
  let wakes = 0;
  assert.ok(
    ready.subscribe(() => {
      wakes++;
    }).ok,
  );
  assert.ok(
    !Store.create(protocol(), {
      state: emptyApp,
      services: { downloads: inline },
      inbox: bus.inbox,
    }).ok,
  );
  assert.equal(wakes, 1);
  assert.equal(ready.current(), "closed");
});

test("held sends and discards are silent; release and closure notify", () => {
  const p = protocol();
  const { sink, inbox, held } = heldBus(p, { workerCapacity: 1, session: 1 });
  const ready = inbox.readiness();
  const a = p.resolveOrThrow(rootPath(app).child(aSlot));
  const store = Store.createOrThrow(p, { state: emptyApp, services: { downloads: inline }, inbox });
  let wakes = 0;
  assert.ok(
    ready.subscribe(() => {
      wakes++;
    }).ok,
  );
  sink.trySendTo(a, downloadEvents, pushed("discarded"));
  assert.equal(ready.current(), undefined);
  const first = held.list()[0];
  assert.ok(first);
  held.discard(first.id);
  assert.equal(wakes, 0);
  sink.trySendTo(a, downloadEvents, pushed("released"));
  const second = held.list()[0];
  assert.ok(second);
  assert.ok(held.release(second.id).ok);
  assert.equal(wakes, 1);
  assert.deepEqual(store.drainEvents(1), { ok: true, delivered: 1 });
  store.close();
  assert.equal(wakes, 2);
});

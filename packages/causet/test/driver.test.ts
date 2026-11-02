// A host-owned callback loop drives a synchronous Store through readiness.
import assert from "node:assert/strict";
import { test } from "node:test";
import { eventBus, heldBus } from "../src/hosting/index.ts";
import { component, ManualClock, message, Registry, rootPath, Store } from "../src/index.ts";
import {
  app,
  aSlot,
  downloadEvents,
  emptyApp,
  fixture,
  inline,
  protocol,
  pushed,
  threaded,
} from "./support/downloads.ts";
import { driveUntil } from "./support/driver.ts";

test("a host callback loop drains worker replies alongside root inputs", async () => {
  const f = fixture(threaded(false), 16);
  const done = driveUntil(
    f.store,
    (state) => state.a.done.length === 1 && state.b.done.length === 1,
    { batch: 1 },
  );
  f.store.dispatchOrThrow(f.a, { kind: "downloader.fetch", url: "alpha" });
  f.store.dispatchOrThrow(f.b, { kind: "downloader.fetch", url: "bravo" });
  await done;
  assert.deepEqual(f.store.state.a.done, [["alpha", 5]]);
  const registration = f.store.readiness().subscribe(() => {});
  assert.ok(registration.ok, "the host released its wake registration");
  registration.subscription.cancel();
});

test("a host driver observes closure and faults and releases its registration", async () => {
  for (const fault of [false, true]) {
    const f = fixture(inline, 1);
    const driven = driveUntil(f.store, () => false);
    const rejected = assert.rejects(
      driven,
      fault ? /downloader crashed/ : /closed before completion/,
    );
    if (fault) assert.ok(!f.store.dispatchTo(f.a, { kind: "downloader.crash" }).ok);
    else f.store.close();
    await rejected;
  }
});

// An Event whose Action's Effect closes the Store, or faults it, during the
// drain that delivers it, with fewer Events than a batch: the driver must
// see the bus closed when its turn ends, not wait for a notification that
// already came.
test("a host driver stops when the Store closes or faults during its own drain", async () => {
  for (const how of ["close", "fault"] as const) {
    type Stop = { readonly kind: "stopper.stop" };
    const stops = message<Stop>("stopper.stop");
    let store: Store<number, () => void> | undefined;
    const stopper = component<number, () => void>()({
      name: "stopper",
      actions: message<{ readonly kind: "stopper.go" }>("stopper.action"),
      effects: message<{ readonly kind: "stopper.end" }>("stopper.effect"),
      reduce(ctx) {
        ctx.update((n) => n + 1);
        ctx.emitEffect({ kind: "stopper.end" });
      },
      handle(ctx) {
        ctx.service();
      },
      register(r) {
        r.event(stops, (_, port) => port.emitAction({ kind: "stopper.go" }));
      },
    });
    const registry = new Registry<number, () => void>();
    registry.root(stopper);
    const proto = registry.freezeOrThrow();
    const { sink, inbox } = eventBus(proto, { workerCapacity: 16, session: 1 });
    store = Store.createOrThrow(proto, {
      state: 0,
      services: () => {
        if (how === "fault") throw new Error("stopper faulted");
        store?.close();
      },
      inbox,
      clock: new ManualClock(1_000),
    });
    const rejected = assert.rejects(
      driveUntil(store, () => false, { timeout: 1_000 }),
      how === "fault" ? /stopper faulted/ : /closed before completion/,
    );
    assert.ok(
      sink.trySendTo(proto.resolveOrThrow(rootPath(stopper)), stops, { kind: "stopper.stop" }).ok,
    );
    await rejected;
    assert.equal(store.state, 1);
  }
});

test("a send during the Store's run takes the Store lane, any other the worker lane", () => {
  const proto = protocol();
  const { sink, inbox, held } = heldBus(proto, { workerCapacity: 4, session: 1 });
  const store = Store.createOrThrow(proto, {
    state: emptyApp,
    services: { downloads: inline },
    inbox,
  });
  const a = proto.resolveOrThrow(rootPath(app).child(aSlot));
  // Before any root input, between root inputs, and from a reply kept for later.
  sink.trySendTo(a, downloadEvents, pushed("before"));
  store.dispatchOrThrow(a, {
    kind: "downloader.within",
    run: () => {
      sink.trySendTo(a, downloadEvents, pushed("during"));
      sink.trySendToAsWorker(a, downloadEvents, pushed("as a worker"));
    },
  });
  sink.trySendTo(a, downloadEvents, pushed("after"));
  assert.deepEqual(
    held.list().map((e) => [held.inspect(e.id, downloadEvents), e.lane]),
    [
      [pushed("before"), "worker"],
      [pushed("during"), "store"],
      [pushed("as a worker"), "worker"],
      [pushed("after"), "worker"],
    ],
  );
});

test("a Store called from inside its own root input faults", () => {
  const f = fixture(inline, 4);
  const r = f.store.dispatchTo(f.a, {
    kind: "downloader.within",
    run: () => f.store.dispatchTo(f.counter, { kind: "counter.inc" }),
  });
  assert.deepEqual(r, {
    ok: false,
    error: { kind: "faulted", message: "causet: a Store called from inside its own root input" },
  });
});

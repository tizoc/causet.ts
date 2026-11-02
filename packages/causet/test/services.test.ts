// The downloads scenario: Effects, a shared Service, and replies as Events
// through `drainEvents` (the Rust port's tests/services.rs, as the OCaml port
// has it). The threaded Service answers from a timer callback, outside the
// Store's run, as a worker thread does.

import assert from "node:assert/strict";
import { test } from "node:test";
import { child, component, field, Registry } from "../src/index.ts";
import {
  type AppServices,
  type AppState,
  dispatchText,
  downloadEvents,
  downloader,
  drainText,
  drainUntil,
  fixture,
  inc,
  inline,
  noops,
  pushed,
  sendText,
  threaded,
} from "./support/downloads.ts";

test("request round trip through a shared threaded Service", async () => {
  const f = fixture(threaded(false), 16);
  f.store.dispatchOrThrow(f.a, { kind: "downloader.fetch", url: "alpha" });
  f.store.dispatchOrThrow(f.b, { kind: "downloader.fetch", url: "bravo-long" });
  await drainUntil(f.store, (s) => s.a.done.length > 0 && s.b.done.length > 0);
  const s = f.store.state;
  assert.deepEqual(s.a.done, [["alpha", 5]]);
  assert.deepEqual(s.b.done, [["bravo-long", 10]]);
  assert.ok(s.a.pending.length === 0 && s.b.pending.length === 0, "nothing pending");
  assert.ok(s.a.stale.length === 0 && s.b.stale.length === 0, "nothing stale");
  // Each reply is a root Event execution at the mount that asked, and its
  // route names the Effect that issued it.
  for (const path of ["/a", "/b"]) {
    const eff = f.log.entries.find((e) => e.category === "effect" && e.path === path);
    const event = f.log.entries.find((e) => e.category === "event" && e.path === path);
    assert.ok(eff && event, `${path}: the fetch Effect and its reply`);
    assert.equal(event.answers, eff.id, `${path} answers`);
    assert.equal(event.causal, event.id, `${path}: an Event is a root input`);
  }
  f.store.close();
});

test("a duplicate reply is ignored as stale", async () => {
  const f = fixture(threaded(true), 16);
  f.store.dispatchOrThrow(f.a, { kind: "downloader.fetch", url: "alpha" });
  await drainUntil(f.store, (s) => s.a.done.length === 1 && s.a.stale.length === 1);
  assert.equal(f.store.state.a.done.length, 1);
  assert.equal(f.store.state.a.stale.length, 1);
  f.store.close();
});

test("the Store lane is unbounded and drained before the worker lane", () => {
  const f = fixture(inline, 1);
  // Replies sent during the Store's run: three, with a worker capacity of 1.
  for (const url of ["one", "two", "three"])
    f.store.dispatchOrThrow(f.a, { kind: "downloader.fetch", url });
  // A worker fills the bounded lane and gets its Event back.
  assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("w1"))), "Ok");
  assert.equal(
    sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("w2")), downloadEvents.debug),
    'full Pushed { note: "w2" }',
  );
  assert.equal(drainText(f.store.drainEvents(16)), "Ok 4");
  assert.deepEqual(
    f.log.entries.filter((e) => e.category === "event").map((e) => e.kind),
    ["download.done", "download.done", "download.done", "download.pushed"],
    "Store lane first",
  );
  assert.equal(f.store.state.a.done.length, 3);
  assert.deepEqual(f.store.state.a.pushed, ["w1"]);
  f.store.close();
});

test("a refused synchronous child leaves no ordinal gap", () => {
  const f = fixture(inline, 4);
  f.store.dispatchOrThrow(f.a, { kind: "downloader.probe" });
  const trace = f.log.entries;
  assert.deepEqual(
    trace.map((e) => [e.category, e.kind]),
    [
      ["action", "downloader.probe"],
      ["effect", "downloader.effect.probe"],
      ["action", "downloader.note"],
    ],
  );
  const [, eff, note] = trace;
  assert.ok(note?.origin, "an Effect child has an origin");
  assert.equal(note.origin.causal, eff?.id, "caused by the Effect");
  assert.equal(note.origin.emissionOrdinal, 0, "the refused attempt claimed nothing");
  assert.deepEqual(f.store.state.a.notes, [1]);
});

test("a reply for an unregistered Event faults", () => {
  const f = fixture(inline, 4);
  const text = dispatchText(f.store.dispatchTo(f.a, { kind: "downloader.bad_reply" }));
  assert.match(text, /^faulted: .*\/a never registered Event ping/);
});

test("a leaf without Effects needs no Service binding", () => {
  const f = fixture(inline, 4);
  f.store.dispatchOrThrow(f.counter, inc);
  assert.equal(f.store.state.counter.n, 1);
});

test("an effectful child without a Service projection fails freeze", () => {
  const unwiredSlot = child<AppState>()("a", downloader);
  const unwired = component<AppState, AppServices>()({
    name: "unwired",
    actions: noops,
    reduce() {},
    register(r) {
      r.child(unwiredSlot, { lens: field("a") });
    },
  });
  const registry = new Registry<AppState, AppServices>();
  registry.root(unwired);
  const r = registry.freeze();
  assert.ok(!r.ok);
  assert.deepEqual(r.problems, [{ kind: "noServiceProjection", path: "/a", at: "/a" }]);
});

test("a closed bus hands the Event back", () => {
  const f = fixture(inline, 4);
  f.store.close();
  const r = f.sink.trySendTo(f.a, downloadEvents, pushed("late"));
  assert.deepEqual(r, { ok: false, error: { kind: "closed", event: pushed("late") } });
});

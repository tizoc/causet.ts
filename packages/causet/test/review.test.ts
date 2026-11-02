// Regressions from the independent reviews of the prototype (the Rust
// port's tests/review.rs, review_followup.rs and review_hardening.rs, as
// the OCaml port has them), plus a composite with no Effects carrying its
// child's Service. The two hardening tests about dropping an unused inbox
// and about root types do not apply: there is no drop, and the type checker
// rejects a State of another type than the root's.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import { child, component, field, Registry, rootPath, Store } from "../src/index.ts";
import {
  app,
  aSlot,
  type DownloaderState,
  type DownloadService,
  downloadEvents,
  downloader,
  emptyApp,
  emptyDownloader,
  fixture,
  inline,
  noops,
  pings,
  protocol,
  pushed,
  sendText,
  within,
} from "./support/downloads.ts";

const show = downloadEvents.debug;

describe("review", () => {
  test("a closed store lane returns the event during the store's run", () => {
    const f = fixture(inline, 4);
    f.store.close();
    // A closed Store still runs root inputs; its bus refuses every send.
    within(f, () => {
      const r = f.sink.trySendTo(f.a, downloadEvents, pushed("late"));
      assert.equal(sendText(r, show), 'closed Pushed { note: "late" }');
    });
  });

  test("a closed store returns the event outside its run", () => {
    const f = fixture(inline, 4);
    f.store.close();
    const r = f.sink.trySendTo(f.a, downloadEvents, pushed("late"));
    assert.equal(sendText(r, show), 'closed Pushed { note: "late" }');
  });

  test("event sink rejects a foreign protocol mount", () => {
    const foreign = fixture(inline, 4);
    const local = fixture(inline, 4);
    const sent = local.sink.trySendTo(foreign.a, downloadEvents, pushed("foreign mount"));
    assert.deepEqual(sent, {
      ok: false,
      error: { kind: "wrongProtocol", event: pushed("foreign mount") },
    });
    assert.deepEqual(local.store.drainEvents(1), { ok: true, delivered: 0 });
    assert.deepEqual(local.store.state.a.pushed, []);
  });

  test("a store refuses a bus made for another protocol", () => {
    const { inbox } = eventBus(protocol(), { workerCapacity: 4 });
    const r = Store.create(protocol(), { state: emptyApp, services: { downloads: inline }, inbox });
    assert.deepEqual(r, { ok: false, error: { kind: "foreignBus" } });
  });

  test("no effects with a service carries a child's service", () => {
    // A composite with no Effects whose child has some: it carries the
    // child's Service through it.
    interface HubState {
      readonly downloads: DownloaderState;
    }
    interface HubServices {
      readonly downloadsService: DownloadService;
    }
    const downloadsSlot = child<HubState>()("downloads", downloader);
    const hub = component<HubState, HubServices>()({
      name: "hub",
      actions: noops,
      reduce() {},
      register(r) {
        r.child(downloadsSlot, {
          lens: field("downloads"),
          service: (svc) => svc.downloadsService,
        });
      },
    });
    const registry = new Registry<HubState, HubServices>();
    registry.root(hub);
    const frozen = registry.freeze();
    assert.ok(frozen.ok, "the child's Service is reachable");
    const p = frozen.protocol;
    const { inbox } = eventBus(p, { workerCapacity: 4 });
    const store = Store.createOrThrow(p, {
      state: { downloads: emptyDownloader },
      services: { downloadsService: inline },
      inbox,
    });
    store.dispatchOrThrow(p.resolveOrThrow(rootPath(hub).child(downloadsSlot)), {
      kind: "downloader.fetch",
      url: "alpha",
    });
    store.drainEvents(16);
    assert.deepEqual(store.state.downloads.done, [["alpha", 5]]);
  });
});

describe("review followup", () => {
  test("external unregistered events are rejected before enqueueing", () => {
    const f = fixture(inline, 4);
    // The downloader never registers Ping.
    const sent = f.sink.trySendTo(f.a, pings, { kind: "ping" });
    assert.deepEqual(sent, { ok: false, error: { kind: "unregistered", event: { kind: "ping" } } });
    assert.deepEqual(f.store.drainEvents(1), { ok: true, delivered: 0 }, "nothing was queued");
  });
});

describe("review hardening", () => {
  test("rejecting a foreign bus closes its inbox", () => {
    const first = protocol();
    const a = first.resolveOrThrow(rootPath(app).child(aSlot));
    const { sink, inbox } = eventBus(first, { workerCapacity: 1 });
    const r = Store.create(protocol(), { state: emptyApp, services: { downloads: inline }, inbox });
    assert.deepEqual(r, { ok: false, error: { kind: "foreignBus" } });
    assert.deepEqual(sink.trySendTo(a, downloadEvents, pushed("late")), {
      ok: false,
      error: { kind: "closed", event: pushed("late") },
    });
  });
});

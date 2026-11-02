// Observers on the downloads scenario (the Rust port's tests/observers.rs,
// as the OCaml port has it): payloads at start only, Events and synchronous
// children in the lifecycle, faults and bus depths; and the observer edges
// of the Rust port's tests/review_observer_edges.rs: an observer's throw
// faults the Store at its own boundary, and so does a clock that fails as a
// synchronous Effect child starts. (Rust's Stats test is not ported: there
// is no Stats observer yet, and it is about `&'static str` identity.)

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cartAction, open, paymentsAction } from "../src/guide/shop.ts";
import { type Clock, ManualClock, payloadAs } from "../src/index.ts";
import { debugPayload } from "../src/message.ts";
import { phaseDebug } from "../src/observe.ts";
import { type Observer, TraceLog } from "../src/observers/index.ts";
import {
  dispatchText,
  downloadEvents,
  drainText,
  type Fixture,
  fixture,
  inc,
  inline,
  pushed,
  sendText,
} from "./support/downloads.ts";

// Every callback as one line, payloads in their Debug form.
function callsObserver(lines: string[]): Observer {
  return {
    actionStart: (e, p) => lines.push(`action_start ${e.path} ${e.kind} ${debugPayload(p)}`),
    actionFinish: (e) => lines.push(`action_finish ${e.kind}`),
    actionSettled: (e) => lines.push(`action_settled ${e.kind}`),
    effectStart: (e, p) => lines.push(`effect_start ${e.path} ${e.kind} ${debugPayload(p)}`),
    effectFinish: (e) => lines.push(`effect_finish ${e.kind}`),
    eventStart: (e, p) =>
      lines.push(
        `event_start ${e.path} ${e.kind} answers=${e.answers !== undefined} ${debugPayload(p)}`,
      ),
    eventFinish: (e) => lines.push(`event_finish ${e.kind}`),
    eventSettled: (e) => lines.push(`event_settled ${e.kind}`),
    fault: (f) => lines.push(`fault ${phaseDebug(f.phase)} at=${f.at !== undefined} ${f.message}`),
    bus: (d) => lines.push(`bus ${d.storeLane} ${d.workerLane} ${d.rejectedFull}`),
  };
}

function withCalls(f: Fixture): string[] {
  const lines: string[] = [];
  f.store.addObserver(callsObserver(lines));
  return lines;
}

// Replaces each `RequestId { .. }`, whose IDs name the run, with `R`.
const redact = (line: string): string => line.replace(/RequestId \{[^}]*\}/g, "R");

describe("observers", () => {
  test("a request and its reply reach observers in lifecycle order", () => {
    const f = fixture(inline, 4);
    const calls = withCalls(f);
    f.store.dispatchOrThrow(f.a, { kind: "downloader.fetch", url: "alpha" });
    f.store.drainEvents(16);
    assert.deepEqual(calls.map(redact), [
      'action_start /a downloader.fetch Fetch("alpha")',
      "action_finish downloader.fetch",
      'effect_start /a downloader.effect.fetch Fetch { request: R, url: "alpha" }',
      "effect_finish downloader.effect.fetch",
      "action_settled downloader.fetch",
      // The inline service replied on the Store lane.
      "bus 1 0 0",
      "event_start /a download.done answers=true Done { request: R, bytes: 5 }",
      "event_finish download.done",
      "action_start /a downloader.completed Completed { request: R, bytes: 5 }",
      "action_finish downloader.completed",
      'action_start /a downloader.finished Finished { url: "alpha", bytes: 5 }',
      "action_finish downloader.finished",
      "action_settled downloader.finished",
      "action_settled downloader.completed",
      "event_settled download.done",
    ]);
  });

  test("synchronous effect children run inside their effect", () => {
    const f = fixture(inline, 4);
    const calls = withCalls(f);
    f.store.dispatchOrThrow(f.a, { kind: "downloader.probe" });
    // Note 0 is refused: no callback. Note 1 runs whole before the Effect finishes.
    assert.deepEqual(calls, [
      "action_start /a downloader.probe Probe",
      "action_finish downloader.probe",
      "effect_start /a downloader.effect.probe Probe",
      "action_start /a downloader.note Note(1)",
      "action_finish downloader.note",
      "action_settled downloader.note",
      "effect_finish downloader.effect.probe",
      "action_settled downloader.probe",
    ]);
  });

  test("a fault reaches observers with its phase and reason", () => {
    const f = fixture(inline, 4);
    const calls = withCalls(f);
    assert.ok(!f.store.dispatchTo(f.a, { kind: "downloader.crash" }).ok);
    assert.deepEqual(calls, [
      "action_start /a downloader.crash Crash",
      "fault Reducer at=true downloader crashed",
    ]);
    // An admission throw belongs to no execution.
    const g = fixture(inline, 4);
    const gCalls = withCalls(g);
    assert.ok(!g.store.dispatchTo(g.a, { kind: "downloader.explode" }).ok);
    assert.deepEqual(gCalls, ["fault Admission at=false admission exploded"]);
  });

  test("a drain reports lane depths and full rejections", () => {
    const f = fixture(inline, 1);
    const calls = withCalls(f);
    assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("first"))), "Ok");
    assert.equal(
      sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("second"))),
      `full ${'Pushed { note: "second" }'}`,
    );
    assert.equal(drainText(f.store.drainEvents(16)), "Ok 1");
    assert.equal(drainText(f.store.drainEvents(16)), "Ok 0");
    // Depths are taken before draining; the count resets once reported.
    assert.deepEqual(
      calls.filter((c) => c.startsWith("bus")),
      ["bus 0 1 1", "bus 0 0 0"],
    );
  });

  test("a panicking observer faults the store", () => {
    const f = fixture(inline, 4);
    f.store.addObserver({
      actionFinish: () => {
        throw new Error("observer broke");
      },
    });
    f.store.addObserver(new TraceLog());
    assert.equal(dispatchText(f.store.dispatchTo(f.counter, inc)), "faulted: observer broke");
    // It ran inside the root input: the counter's Action had started.
    assert.equal(f.log.entries.length, 1);
  });

  // An observer reads a payload as its own type: the Actions it knows, read
  // exactly, and nothing for the others.
  test("an observer reads a payload as its type", () => {
    const prices: number[] = [];
    const shop = open();
    shop.store.addObserver({
      actionStart(_, payload) {
        const add = payloadAs(payload, cartAction);
        if (add?.kind === "cart.add") prices.push(add.price);
        // Another message type is not a cart action.
        if (payloadAs(payload, paymentsAction) !== undefined) assert.equal(add, undefined);
      },
    });
    for (const price of [3, 4])
      shop.store.dispatchOrThrow(shop.cart, { kind: "cart.add", item: "tea", price });
    shop.store.dispatchOrThrow(shop.cart, { kind: "cart.checkout" });
    shop.store.drainEvents(16);
    assert.deepEqual(prices, [3, 4]);
  });
});

describe("observer edges", () => {
  const manual = (): Clock => new ManualClock(1000);

  test("an observer fault faults the store at its boundary", () => {
    const f = fixture(inline, 4, { clock: manual() });
    f.store.addObserver({
      actionFinish: () => {
        throw new Error("observer broke");
      },
    });
    assert.equal(dispatchText(f.store.dispatchTo(f.counter, inc)), "faulted: observer broke");
    assert.equal(f.store.state.counter.n, 1);
  });

  test("a child start observer fault stops before the child runs", () => {
    const f = fixture(inline, 4, { clock: manual() });
    f.store.addObserver({
      actionStart: (e) => {
        if (e.kind === "downloader.note") throw new Error("child start observer broke");
      },
    });
    assert.equal(
      dispatchText(f.store.dispatchTo(f.a, { kind: "downloader.probe" })),
      "faulted: child start observer broke",
    );
    assert.deepEqual(f.store.state.a.notes, []);
  });

  test("a clock fault starting a synchronous effect child faults", () => {
    // Fails on its fourth reading: the anchor, the root Probe, its Effect,
    // then the admitted synchronous Note 1.
    let reads = 0;
    const clock: Clock = {
      now() {
        reads++;
        if (!(reads < 4)) throw new Error("clock stopped");
        return 1000 + reads;
      },
    };
    const f = fixture(inline, 4, { clock });
    assert.equal(
      dispatchText(f.store.dispatchTo(f.a, { kind: "downloader.probe" })),
      "faulted: clock stopped",
    );
  });

  test("an effect finish observer fault comes after the synchronous children", () => {
    const f = fixture(inline, 4, { clock: manual() });
    f.store.addObserver({
      effectFinish: () => {
        throw new Error("effect finish observer broke");
      },
    });
    assert.ok(!f.store.dispatchTo(f.a, { kind: "downloader.probe" }).ok);
    assert.deepEqual(f.store.state.a.notes, [1], "the child ran before the Effect finished");
  });

  test("a bus observer fault faults the store", () => {
    const f = fixture(inline, 4, { clock: manual() });
    f.store.dispatchOrThrow(f.counter, inc);
    f.store.addObserver({
      bus: () => {
        throw new Error("bus observer broke");
      },
    });
    assert.equal(drainText(f.store.drainEvents(16)), "faulted: bus observer broke");
  });
});

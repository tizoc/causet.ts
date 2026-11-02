// Port of the Rust tests/clock.rs and tests/review_clock_edges.rs (and the
// OCaml port's).
//
// The execution clock: execution IDs count executions from 1, apart from
// time; execution times are `max(previous, now)`, so they never go back;
// root Actions are admitted at their ingress time, queued Actions at the
// time of the most recently executed item. A clock that throws faults the
// Store, and closing the Store wakes a sender waiting for room.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import {
  type Clock,
  ClockOffset,
  component,
  ManualClock,
  message,
  Registry,
  rootPath,
  Store,
  systemClock,
  type Timestamp,
} from "../src/index.ts";
import { TraceLog } from "../src/observers/index.ts";
import {
  dispatchText,
  downloadEvents,
  fixture,
  inc,
  inline,
  pushed,
  sendText,
} from "./support/downloads.ts";

interface GateState {
  /** `late` and `ping` are admitted only before this time. */
  readonly deadline: Timestamp;
  /** Each executed Action's kind and `meta.time`. */
  readonly ran: ReadonlyArray<readonly [string, Timestamp]>;
}

type GateAction =
  /** Queues a `late`. */
  | { readonly kind: "gate.start" }
  | { readonly kind: "gate.late" }
  | { readonly kind: "gate.ping" }
  /** Its enabling check throws when admitted after `limit`. */
  | { readonly kind: "gate.panic_after"; readonly limit: Timestamp };

const gate = component<GateState>()({
  name: "gate",
  actions: message<GateAction>("gate.action"),
  isEnabled(state, action, now) {
    switch (action.kind) {
      case "gate.start":
        return true;
      case "gate.late":
      case "gate.ping":
        return now < state.deadline;
      case "gate.panic_after":
        if (!(now <= action.limit)) throw new Error(`admitted at ${now}, after ${action.limit}`);
        return true;
    }
  },
  reduce(ctx, action, meta) {
    ctx.update((s) => ({ ...s, ran: [...s.ran, [action.kind, meta.time] as const] }));
    if (action.kind === "gate.start") ctx.emitAction({ kind: "gate.late" });
  },
});

// Moves `step` forward on every reading. The Store's first reading, as it
// is made, is its anchor.
function stepClock(now: Timestamp, step: number): Clock {
  let t = now;
  return {
    now() {
      t += step;
      return t;
    },
  };
}

function store(state: GateState, clock: Clock) {
  const registry = new Registry<GateState, undefined>();
  registry.root(gate);
  const p = registry.freezeOrThrow();
  const { inbox } = eventBus(p, { workerCapacity: 4 });
  const s = Store.createOrThrow(p, { state, services: undefined, inbox, clock });
  const log = new TraceLog();
  s.addObserver(log);
  return { s, log, gate: p.resolveOrThrow(rootPath(gate)) };
}

const far = (): GateState => ({ deadline: Number.MAX_SAFE_INTEGER, ran: [] });
const idTime = (log: TraceLog): number[][] => log.entries.map((e) => [e.id, e.time]);
const executed = { ok: true, outcome: "executed" } as const;
const disabled = { ok: true, outcome: "disabled" } as const;

describe("clock", () => {
  test("ids count executions and a standing clock gives equal times", () => {
    const { s, log, gate: g } = store(far(), new ManualClock(1000));
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.ping" }), executed);
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.ping" }), executed);
    assert.deepEqual(idTime(log), [
      [1, 1000],
      [2, 1000],
    ]);
  });

  test("times follow the clock forward and never backwards", () => {
    const clock = new ManualClock(1000);
    const { s, log, gate: g } = store(far(), clock);
    clock.set(5000);
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.ping" }), executed);
    clock.set(10);
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.ping" }), executed);
    assert.deepEqual(idTime(log), [
      [1, 5000],
      [2, 5000],
    ]);
    assert.deepEqual(s.state.ran, [
      ["gate.ping", 5000],
      ["gate.ping", 5000],
    ]);
  });

  test("a root action is admitted at its ingress time and a refused time is discarded", () => {
    const clock = new ManualClock(1000);
    const { s, log, gate: g } = store({ deadline: 1500, ran: [] }, clock);
    // Admission reads the ingress time (1600), not the previous execution's
    // time (1000): past the deadline, refused.
    clock.set(1600);
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.ping" }), disabled);
    assert.equal(s.executions, 0);
    // The refused reading took no ID and moved no time: the next execution
    // is the first, at the clock's reading.
    clock.set(1200);
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.ping" }), executed);
    assert.deepEqual(idTime(log), [[1, 1200]]);
  });

  test("a queued action is admitted at the time of the last execution", () => {
    // Readings: 1000 for the anchor, 1100 at Start's ingress, 1200 when Late starts.
    const { s, gate: g } = store({ deadline: 1150, ran: [] }, stepClock(900, 100));
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.start" }), executed);
    // Late was admitted at Start's time (1100 < 1150), not at the clock's
    // next reading, and then took that reading as its own time.
    assert.deepEqual(s.state.ran, [
      ["gate.start", 1100],
      ["gate.late", 1200],
    ]);
  });

  test("a clock at its end keeps its time and executions go on", () => {
    // Rust's `Timestamp::MAX`; here the largest exact time, 2^53 - 1.
    const end = Number.MAX_SAFE_INTEGER;
    const { s, log, gate: g } = store(far(), new ManualClock(end));
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.panic_after", limit: end }), executed);
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.ping" }), disabled);
    assert.deepEqual(s.dispatchTo(g, { kind: "gate.start" }), executed);
    // Ping, and the Late that Start queues, are refused: `now < deadline`
    // cannot hold at the end of time. Neither takes an ID.
    assert.deepEqual(idTime(log), [
      [1, end],
      [2, end],
    ]);
  });

  test("the system clock reads the real time and its offset", () => {
    const second = 1_000_000_000;
    const before = Date.now() * 1_000_000;
    const reading = systemClock().now();
    assert.ok(
      reading >= before && reading <= Date.now() * 1_000_000 + second,
      `${reading} near ${before}`,
    );
    // The application corrects it as it learns the machine's error.
    const offset = new ClockOffset(0);
    const clock = systemClock(offset);
    offset.set(3_600 * second);
    assert.ok(clock.now() >= before + 3_600 * second, "the offset applies to every reading");
  });
});

// Throws on its `n`th reading.
function failsAt(n: number): Clock {
  let reads = 0;
  return {
    now() {
      reads++;
      if (!(reads < n)) throw new Error("clock stopped");
      return 1000 + reads;
    },
  };
}

describe("review clock edges", () => {
  test("a panicking clock faults the store", () => {
    const f = fixture(inline, 1, { clock: failsAt(3) });
    assert.equal(dispatchText(f.store.dispatchTo(f.counter, inc)), "executed");
    assert.equal(dispatchText(f.store.dispatchTo(f.counter, inc)), "faulted: clock stopped");
  });

  // Rust drops the Store, which closes the bus before the Services drop,
  // and the Service's `Drop` joins its worker. Here `close` is the Store
  // going away, and a sender waiting for room learns of it at once.
  test("the bus closes before a service joins its worker", async () => {
    const f = fixture(
      {
        fetch() {
          throw new Error("no request is needed for the shutdown test");
        },
      },
      1,
    );
    // No root input runs, so this fills the bounded worker lane.
    assert.equal(sendText(f.sink.trySendTo(f.a, downloadEvents, pushed("first"))), "Ok");
    const waiting = f.sink.sendTimeoutTo(f.a, downloadEvents, pushed("second"), 100);
    f.store.close();
    assert.equal(sendText(await waiting, downloadEvents.debug), 'closed Pushed { note: "second" }');
  });

  test("a clock failure inside an execution faults the store", () => {
    // The anchor, then Probe at 1002; its Effect's clock read fails.
    const f = fixture(inline, 1, { clock: failsAt(3) });
    assert.equal(
      dispatchText(f.store.dispatchTo(f.a, { kind: "downloader.probe" })),
      "faulted: clock stopped",
    );
  });
});

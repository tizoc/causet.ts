// The timer Service (the Rust port's tests/timer.rs and
// tests/review_timer_edges.rs, as the OCaml port has them): `TimerFired`
// through the bus, in deadline order, first in first out at equal
// deadlines, waiting for room on a full worker lane without blocking the
// timers set meanwhile, and nothing left armed once the timer stops. A
// simulated timer fires only when its control fires it, on a manual clock.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { eventBus } from "../src/hosting/index.ts";
import { ManualClock, RequestId, Store, Timer, timerFired } from "../src/index.ts";
import { type AlarmState, drain, empty, mount, ms, protocol, set } from "./support/alarms.ts";
import { sleep } from "./support/downloads.ts";
import { driveUntil } from "./support/driver.ts";

function store(workerCapacity = 16) {
  const p = protocol();
  const { sink, inbox } = eventBus(p, { workerCapacity });
  const timer = Timer.create();
  const s = Store.createOrThrow(p, { state: empty, services: timer, inbox });
  return { s, sink, alarms: mount(p), timer };
}

// Drains as Events come until `count` alarms fired, or five seconds pass.
function untilFired(s: Store<AlarmState, Timer>, count: number, batch = 16): Promise<void> {
  return driveUntil(s, (state) => state.fired.length >= count, { batch });
}

describe("timer", () => {
  test("timers fire in deadline order, equal deadlines in the order set", async () => {
    const { s, alarms, timer } = store();
    try {
      // Deadlines are taken when each timer is set: "late" stays last only
      // if the next two are set within 230 ms.
      set(s, alarms, "late", 250);
      set(s, alarms, "first", 20);
      set(s, alarms, "second", 20);
      await untilFired(s, 3);
      assert.deepEqual(s.state.fired, ["first", "second", "late"]);
    } finally {
      s.close();
      timer.stop();
    }
  });

  test("closing the Store stops the timer with alarms still pending", () => {
    const { s, alarms, timer } = store();
    set(s, alarms, "never", 60_000);
    // Stopped, the timer clears its `setTimeout`: nothing keeps the process
    // waiting a minute for it.
    s.close();
    timer.stop();
  });

  test("a simulated timer fires only when its control fires it on the shared clock", () => {
    const clock = new ManualClock(1_000 * ms);
    const { timer, control } = Timer.simulated(clock);
    const p = protocol();
    const { inbox } = eventBus(p, { workerCapacity: 16 });
    const s = Store.createOrThrow(p, { state: empty, services: timer, inbox, clock });
    const alarms = mount(p);
    set(s, alarms, "late", 250);
    set(s, alarms, "first", 20);
    set(s, alarms, "second", 20);
    assert.deepEqual([control.pending(), control.nextDeadline()], [3, 1_020 * ms]);
    // No time passes on its own.
    assert.equal(control.fireDue(), 0);
    clock.advance(20 * ms);
    assert.equal(control.fireDue(), 2);
    assert.equal(drain(s, 16), 2);
    assert.deepEqual(s.state.fired, ["first", "second"]);
    assert.equal(control.nextDeadline(), 1_250 * ms);
    clock.advance(230 * ms);
    assert.equal(control.fireDue(), 1);
    assert.equal(drain(s, 16), 1);
    assert.deepEqual(s.state.fired, ["first", "second", "late"]);
    assert.deepEqual([control.pending(), control.nextDeadline()], [0, undefined]);
  });

  // Setting timers never waits, even while the timer waits for room on a
  // full worker lane: only the Store drains the lane.
  test("setting timers never blocks while the lane is full", async () => {
    const { s, alarms, timer } = store(1);
    try {
      // Two due at once: the first fills the lane, the second holds the
      // timer waiting for room.
      set(s, alarms, "a", 0);
      set(s, alarms, "b", 0);
      await sleep(50);
      const reply = s.sink.replyFor(alarms, timerFired, 0);
      assert.ok(reply);
      const request = new RequestId(s.session, 0, 0);
      const started = performance.now();
      for (let i = 0; i < 100_000; i++) timer.after(60_000 * ms, reply, request);
      const took = performance.now() - started;
      assert.ok(took < 30_000, `setting timers took ${took} ms`);
      await untilFired(s, 2);
    } finally {
      s.close();
      timer.stop();
    }
  });

  test("stopping a timer twice is safe, and a stopped timer sets nothing", () => {
    const clock = new ManualClock(0);
    const { timer, control } = Timer.simulated(clock);
    const real = Timer.create();
    real.stop();
    real.stop();
    const p = protocol();
    const { sink } = eventBus(p, { workerCapacity: 4 });
    const reply = sink.replyFor(mount(p), timerFired, 1);
    assert.ok(reply);
    timer.after(0, reply, new RequestId(1, 1, 0));
    assert.equal(control.pending(), 1);
    timer.stop();
    timer.stop();
    assert.equal(control.pending(), 0, "stopping drops the timers set");
    timer.after(0, reply, new RequestId(1, 1, 1));
    real.after(0, reply, new RequestId(1, 1, 2));
    assert.equal(control.pending(), 0, "and sets nothing after");
  });
});

describe("review timer edges", () => {
  test("a timer further off than setTimeout can wait arms no overflowing wait", async () => {
    // Past setTimeout's 2^31 - 1 ms, a wait overflowed to 1 ms: the timer
    // woke, found nothing due and armed again, with a warning each time.
    const warnings: string[] = [];
    const onWarning = (w: Error): void => {
      warnings.push(w.name);
    };
    process.on("warning", onWarning);
    const { s, alarms, timer } = store();
    try {
      set(s, alarms, "next month", 30 * 24 * 3_600_000);
      set(s, alarms, "just past the longest wait", 2 ** 31 + 5);
      await sleep(30);
      assert.deepEqual(warnings, []);
      assert.equal(drain(s, 16), 0);
      assert.deepEqual(s.state.fired, []);
    } finally {
      process.off("warning", onWarning);
      s.close();
      timer.stop();
    }
  });

  test("overdue timers keep deadline order after the worker lane was full", async () => {
    const { s, sink, alarms, timer } = store(1);
    try {
      set(s, alarms, "filler", 60_000);
      const [request] = s.state.tags[0] as readonly [RequestId, string];
      assert.ok(
        sink.trySendTo(alarms, timerFired, { kind: "causet.timer_fired", request }).ok,
        "the filler takes the worker lane",
      );
      set(s, alarms, "blocker", 0);
      // Observes a failed send, without draining any Event, so the timer is
      // known to be waiting to deliver "blocker" before more timers arrive.
      let rejected = 0;
      s.addObserver({ bus: (d) => (rejected += d.rejectedFull) });
      const bound = Date.now() + 2_000;
      while (rejected === 0) {
        drain(s, 0);
        if (Date.now() >= bound) assert.fail("the timer did not wait on the full bus");
        await sleep(1);
      }
      set(s, alarms, "late", 100);
      set(s, alarms, "early", 0);
      await sleep(150);
      await untilFired(s, 4, 1);
      assert.deepEqual(s.state.fired, ["filler", "blocker", "early", "late"]);
    } finally {
      s.close();
      timer.stop();
    }
  });
});

test("a host drives timers on an arbitrary clock without scheduling callbacks", () => {
  // What Node keeps alive for timers: a driven timer adds nothing to it.
  const timeouts = (): number =>
    process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const before = timeouts();
  let now = 1_000 * ms;
  const clock = { now: () => now };
  const { timer, control } = Timer.driven(clock);
  const p = protocol();
  const { inbox } = eventBus(p, { workerCapacity: 1 });
  const s = Store.createOrThrow(p, { state: empty, services: timer, inbox, clock });
  const alarms = mount(p);
  set(s, alarms, "later", 20);
  set(s, alarms, "first", 10);
  set(s, alarms, "equal", 10);
  assert.equal(timeouts(), before, "no setTimeout armed");
  assert.equal(control.nextDeadline(), 1_010 * ms);
  assert.equal(control.fireDue(), 0);
  now = 1_020 * ms;
  assert.equal(s.readiness().current(), undefined);
  assert.equal(control.fireDue(), 1);
  assert.equal(s.readiness().current(), "events");
  assert.deepEqual(s.state.fired, []);
  assert.equal(drain(s, 1), 1);
  assert.deepEqual(s.state.fired, ["first"]);
  assert.equal(control.nextDeadline(), 1_010 * ms);
  assert.equal(control.fireDue(), 1);
  drain(s, 1);
  assert.equal(control.fireDue(), 1);
  drain(s, 1);
  assert.deepEqual(s.state.fired, ["first", "equal", "later"]);
  set(s, alarms, "cancelled", 1);
  timer.stop();
  now += ms;
  assert.equal(control.pending(), 0);
  assert.equal(control.fireDue(), 0);
  set(s, alarms, "ignored after stop", 1);
  assert.equal(control.pending(), 0);
  s.close();
});

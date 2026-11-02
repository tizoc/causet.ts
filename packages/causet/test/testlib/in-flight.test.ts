// `InFlight`, a simulated world's messages in flight (the Rust port's
// causet-test tests/in_flight.rs). Rust's end of time, u64::MAX, is
// Number.MAX_SAFE_INTEGER here.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Debug } from "../../src/index.ts";
import { check, InFlight, type Rng } from "../../src/test/index.ts";

const end = Number.MAX_SAFE_INTEGER;

test("in flight delivers by time, then by sending", () => {
  const flight = new InFlight<string>();
  assert.equal(flight.nextTime(), undefined);
  flight.sendAt(20, "c");
  flight.sendAt(10, "a");
  flight.sendAt(10, "b");
  flight.sendAt(30, "d");
  assert.equal(flight.nextTime(), 10);
  assert.deepEqual(flight.due(9), []);
  assert.deepEqual(flight.due(20), ["a", "b", "c"]);
  assert.equal(flight.length, 1);
  assert.deepEqual(flight.due(end), ["d"]);
  assert.ok(flight.isEmpty());
});

test("in flight keeps a channel in order whatever the delays", () => {
  const flight = new InFlight<string, number>();
  assert.equal(flight.sendInOrder(1, 50, "first"), 50);
  // Drawn earlier, it still comes after the channel's last message.
  assert.equal(flight.sendInOrder(1, 10, "second"), 51);
  // Another channel, and a message on none, are not held back.
  assert.equal(flight.sendInOrder(2, 10, "other"), 10);
  flight.sendAt(20, "unordered");
  assert.deepEqual(flight.due(51), ["other", "unordered", "first", "second"]);
});

// Regression: after a message due at the end of time, the next on its
// channel went past it, to a time a number no longer holds exactly.
test("a channel at the end of time keeps its order", () => {
  const flight = new InFlight<string, number>();
  assert.equal(flight.sendInOrder(1, end, "first"), end);
  assert.equal(flight.sendInOrder(1, 0, "second"), end);
  assert.equal(flight.sendInOrder(1, 7, "third"), end);
  assert.deepEqual(flight.due(end), ["first", "second", "third"]);
});

// Regression: a channel's first message was due one after the time asked,
// as if a message had gone before it at zero.
test("a channel's first message is due when asked", () => {
  const flight = new InFlight<string, number>();
  assert.equal(flight.sendInOrder(1, 0, "first"), 0);
  assert.equal(flight.sendInOrder(1, 0, "second"), 1);
  assert.equal(flight.sendInOrder(2, 0, "other"), 0);
  assert.deepEqual(flight.due(0), ["first", "other"]);
});

test("in flight shows what it holds, in order", () => {
  const flight = new InFlight<string>();
  flight.sendAt(5, "b");
  flight.sendAt(3, "a");
  assert.deepEqual(flight.toList(), [
    [3, "a"],
    [5, "b"],
  ]);
  assert.equal(flight.length, 2, "listing takes nothing out");
  assert.ok(Debug.debugValue(flight).includes('"a"'), Debug.debugValue(flight));
});

// Generated sends on three channels and on none, and deliveries, at times
// drawn near both ends of time and between. Checked: each delivery is every
// message due by then, in order of when it is due and then of sending; a
// message off a channel is due when asked; on a channel, never before it
// was asked, its first when asked, one asked after the last message's time
// when asked, and in the order sent.
function generated(rng: Rng): void {
  const time = (): number => {
    switch (rng.below(4)) {
      case 0:
        return rng.below(4);
      case 1:
        return end - rng.below(4);
      default:
        return rng.below(1_000);
    }
  };
  const flight = new InFlight<number, number>();
  // By message: when it is due.
  const dueAt: number[] = [];
  const last = new Map<number, number>();
  let pending: number[] = [];
  const byDue = (a: number, b: number): number =>
    (dueAt[a] as number) - (dueAt[b] as number) || a - b;
  while (rng.more()) {
    const at = time();
    const what = rng.below(3);
    if (what === 0) {
      flight.sendAt(at, dueAt.length);
      dueAt.push(at);
    } else if (what === 1) {
      const channel = rng.below(3);
      const due = flight.sendInOrder(channel, at, dueAt.length);
      assert.ok(due >= at, `due at ${due}, asked for ${at}`);
      const previous = last.get(channel);
      if (previous === undefined) {
        assert.equal(due, at, "a channel's first message");
      } else {
        assert.ok(due >= previous, `due at ${due} before ${previous}`);
        if (at > previous) assert.equal(due, at, `asked after the last, at ${previous}`);
      }
      last.set(channel, due);
      dueAt.push(due);
    } else {
      const expected = pending.filter((m) => (dueAt[m] as number) <= at).sort(byDue);
      assert.deepEqual(flight.due(at), expected, `due at ${at}`);
      pending = pending.filter((m) => (dueAt[m] as number) > at);
      continue;
    }
    pending.push(dueAt.length - 1);
    assert.equal(flight.nextTime(), Math.min(...pending.map((m) => dueAt[m] as number)));
  }
  assert.deepEqual(flight.due(end), [...pending].sort(byDue));
  assert.ok(flight.isEmpty());
}

test("generated in-flight runs deliver in order", () => {
  check(generated);
});

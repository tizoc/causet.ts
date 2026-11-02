// Pending: the first of an answer and its deadline takes a request, and the
// second is stale (the Rust port's pending.rs tests, as the OCaml port has
// them).

import assert from "node:assert/strict";
import { test } from "node:test";
import { Pending, RequestId } from "../src/index.ts";

const request = (index: number): RequestId => new RequestId(1, 1, index);

test("the first to arrive takes the request and the second is stale", () => {
  const p = Pending.empty<string>().add(request(0), "charge");
  const taken = p.take(request(0));
  assert.ok(taken, "pending");
  const [value, rest] = taken;
  assert.equal(value, "charge");
  // The timer for it, or a duplicate answer.
  assert.equal(rest.take(request(0)), undefined);
  assert.equal(rest.take(request(9)), undefined, "never waited on here");
});

test("expire takes what is due in deadline order", () => {
  let p = Pending.empty<string>()
    .add(request(0), "late", 300)
    .add(request(1), "first", 100)
    .add(request(2), "no deadline")
    .add(request(3), "also first", 100);
  assert.equal(p.nextDeadline(), 100);
  const [none, same] = p.expire(99);
  assert.equal(none.length, 0);
  assert.equal(same, p);
  const [due, left] = p.expire(200);
  p = left;
  assert.deepEqual(
    due.map(([, v]) => v),
    ["first", "also first"],
  );
  assert.ok(due[0]?.[0].equals(request(1)) && due[1]?.[0].equals(request(3)), "in request order");
  assert.equal(p.nextDeadline(), 300);
  assert.equal(p.size, 2);
  assert.equal(p.take(request(1)), undefined, "an answer after its deadline is stale");
});

test("a cancelled request is stale and its value can change while it waits", () => {
  let p = Pending.empty<number>().add(request(0), 1, 50);
  p = p.update(request(0), (v) => v + 1);
  assert.equal(p.get(request(0)), 2);
  assert.equal(p.deadline(request(0)), 50);
  p = p.add(request(1), 7).retain((_, v) => v !== 7);
  assert.equal(p.has(request(1)), false, "a request retain dropped is stale");
  p = p.cancel(request(0));
  assert.ok(p.isEmpty());
  assert.equal(p.nextDeadline(), undefined);
});

test("a new request replaces the one in flight", () => {
  const p = Pending.empty<string>()
    .add(request(0), "first search", 100)
    .clear()
    .add(request(1), "second search");
  assert.equal(p.take(request(0)), undefined, "the old answer is stale");
  assert.equal(p.nextDeadline(), undefined);
  assert.equal(p.take(request(1))?.[0], "second search");
});

test("a table is a value: a change leaves the old one as it was", () => {
  const before = Pending.empty<string>().add(request(0), "a");
  const after = before.add(request(1), "b").cancel(request(0));
  assert.deepEqual(before.values(), ["a"]);
  assert.deepEqual(after.values(), ["b"]);
  assert.ok(before.equals(Pending.empty<string>().add(request(0), "a")));
  assert.ok(!before.equals(after));
});

test("deepStrictEqual compares tables by what they wait on, and JSON writes the entries", () => {
  const p = Pending.empty<string>().add(request(1), "b", 50).add(request(0), "a");
  assert.deepStrictEqual(p, Pending.empty<string>().add(request(0), "a").add(request(1), "b", 50));
  assert.notDeepStrictEqual(p, Pending.empty<string>().add(request(0), "a"));
  assert.notDeepStrictEqual(
    p,
    p.update(request(0), () => "c"),
    "another value",
  );
  assert.notDeepStrictEqual(p, p.add(request(1), "b", 60), "another deadline");
  assert.equal(
    JSON.stringify(p),
    '[{"request":{"session":1,"execution":1,"index":0},"value":"a"},' +
      '{"request":{"session":1,"execution":1,"index":1},"value":"b","deadline":50}]',
  );
});

// The context trail: the Rust port's tests of it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ContextTrail } from "../src/index.ts";

function trail(capacity: number, items: number[]): ContextTrail<number> {
  const t = new ContextTrail<number>(capacity);
  for (const x of items) t.push(x);
  return t;
}

test("the trail overwrites the oldest", () => {
  const t = trail(3, [1, 2, 3]);
  assert.deepEqual(t.toArray(), [1, 2, 3]);
  t.push(4);
  assert.deepEqual(t.toArray(), [2, 3, 4]);
  assert.deepEqual([...t], [2, 3, 4]);
});

test("recent iterates oldest to newest", () => {
  assert.deepEqual(trail(4, [10, 11, 12, 13, 14]).recent(2), [13, 14]);
});

test("clear resets", () => {
  const t = trail(2, [1, 2]);
  t.clear();
  assert.equal(t.isEmpty(), true);
  assert.deepEqual(t.toArray(), []);
});

test("a zero capacity is safe", () => {
  const t = trail(0, [1]);
  assert.equal(t.isEmpty(), true);
  assert.equal(t.capacity, 0);
  assert.equal(
    t.getOrPush(
      () => true,
      () => 1,
    ),
    undefined,
  );
});

test("getOrPush finds an entry or pushes a new one, to update in place", () => {
  const t = new ContextTrail<{ id: string; steps: number }>(2);
  const entry = (id: string) =>
    t.getOrPush(
      (e) => e.id === id,
      () => ({ id, steps: 0 }),
    ) ?? assert.fail("no entry");
  entry("a").steps++;
  entry("a").steps++;
  entry("b");
  assert.deepEqual(t.toArray(), [
    { id: "a", steps: 2 },
    { id: "b", steps: 0 },
  ]);
  assert.equal(
    t.find((e) => e.id === "c"),
    undefined,
  );
});

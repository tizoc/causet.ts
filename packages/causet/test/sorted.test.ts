// The sorted tables a State keeps: they iterate in key order whatever the
// order of insertion, as the other ports' ordered maps do, and every change
// leaves the table it was made from as it was.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Debug, naturalOrder, RequestId, SortedMap, SortedSet } from "../src/index.ts";

describe("SortedMap", () => {
  test("iterates in key order, whatever the order of insertion", () => {
    let m = SortedMap.empty<number, string>();
    for (const k of [5, 1, 4, 2, 3]) m = m.set(k, `v${k}`);
    assert.deepEqual([...m.keys()], [1, 2, 3, 4, 5]);
    assert.deepEqual([...m.values()], ["v1", "v2", "v3", "v4", "v5"]);
    assert.deepEqual(
      [...m].map(([k]) => k),
      [1, 2, 3, 4, 5],
    );
  });

  test("a change returns a new table and leaves the old one as it was", () => {
    const a = SortedMap.empty<number, string>().set(1, "one").set(2, "two");
    const b = a.set(2, "deux").delete(1);
    assert.deepEqual(
      [...a],
      [
        [1, "one"],
        [2, "two"],
      ],
    );
    assert.deepEqual([...b], [[2, "deux"]]);
    assert.equal(a.delete(9), a, "deleting what is not there changes nothing");
  });

  test("looks keys up by the comparison, not by identity", () => {
    const m = SortedMap.empty<RequestId, string>(RequestId.compare).set(
      new RequestId(1, 2, 0),
      "x",
    );
    assert.equal(m.get(new RequestId(1, 2, 0)), "x");
    assert.ok(m.has(new RequestId(1, 2, 0)));
    assert.equal(m.get(new RequestId(1, 2, 1)), undefined);
  });

  test("finds the first entry in key order, and compares tables by keys and values", () => {
    const m = SortedMap.empty<number, number>().set(3, 30).set(1, 10).set(2, 20);
    assert.deepEqual(
      m.find((_, v) => v >= 20),
      [2, 20],
    );
    assert.equal(
      m.find((k) => k > 3),
      undefined,
    );
    const same = SortedMap.empty<number, number>().set(1, 10).set(2, 20).set(3, 30);
    assert.ok(m.equals(same, (a, b) => a === b));
    assert.ok(!m.equals(same.set(3, 31), (a, b) => a === b));
    assert.ok(!m.equals(same.delete(3), (a, b) => a === b));
  });

  test("prints as Rust prints a BTreeMap", () => {
    const m = SortedMap.empty<number, string>().set(2, "b").set(1, "a");
    assert.equal(Debug.debugValue(m), '{1: "a", 2: "b"}');
  });
});

describe("the natural order", () => {
  test("orders numbers, bigints and strings, and is the default", () => {
    let m = SortedMap.empty<string, number>();
    for (const k of ["b", "a", "ab", ""]) m = m.set(k, k.length);
    assert.deepEqual([...m.keys()], ["", "a", "ab", "b"]);
    const big = SortedSet.empty<bigint>()
      .add(2n ** 64n)
      .add(-1n)
      .add(0n);
    assert.deepEqual([...big], [-1n, 0n, 2n ** 64n]);
    assert.deepEqual([...SortedSet.empty<number>().add(2.5).add(-3).add(10)], [-3, 2.5, 10]);
  });

  test("orders strings by code point, as Rust and OCaml order UTF-8", () => {
    // U+FF01 is one UTF-16 unit, above the two surrogates U+1F600 is made
    // of: by code unit it comes after, by code point before.
    const s = SortedSet.empty<string>().add("\u{1F600}").add("\uFF01");
    assert.deepEqual([...s], ["\uFF01", "\u{1F600}"]);
    assert.ok(naturalOrder("\uFF01", "\u{1F600}") < 0);
    assert.ok(naturalOrder("\u{1F600}", "\u{1F601}") < 0);
    assert.equal(naturalOrder("x", "x"), 0);
  });

  test("refuses keys it cannot order", () => {
    assert.throws(() => naturalOrder(Number.NaN, 1), RangeError);
    assert.throws(() => naturalOrder<number | string>(1, "1"), TypeError);
  });
});

describe("SortedSet", () => {
  test("keeps its items in order, once each", () => {
    let s = SortedSet.empty<number>();
    for (const n of [3, 1, 2, 3, 1]) s = s.add(n);
    assert.deepEqual([...s], [1, 2, 3]);
    assert.equal(s.size, 3);
    assert.equal(s.add(2), s, "adding what is there changes nothing");
  });

  test("filters and deletes without touching the set it was made from", () => {
    const s = SortedSet.empty<number>().add(1).add(2).add(3);
    assert.deepEqual([...s.filter((n) => n !== 2)], [1, 3]);
    assert.deepEqual([...s.delete(1)], [2, 3]);
    assert.deepEqual([...s], [1, 2, 3]);
    assert.equal(Debug.debugValue(s), "{1, 2, 3}");
  });
});

describe("deepStrictEqual and JSON", () => {
  test("compare and write a map by its entries", () => {
    const m = SortedMap.empty<string, number>().set("b", 2).set("a", 1);
    assert.deepStrictEqual(m, SortedMap.empty<string, number>().set("a", 1).set("b", 2));
    assert.notDeepStrictEqual(m, m.set("b", 3), "another value");
    assert.notDeepStrictEqual(m, m.delete("a"), "another key");
    assert.equal(JSON.stringify(m), '[["a",1],["b",2]]');
  });

  test("compare and write a set by its items", () => {
    const s = SortedSet.empty<number>().add(2).add(1);
    assert.deepStrictEqual(s, SortedSet.empty<number>().add(1).add(2));
    assert.notDeepStrictEqual(s, s.add(3));
    assert.equal(JSON.stringify(s), "[1,2]");
  });
});

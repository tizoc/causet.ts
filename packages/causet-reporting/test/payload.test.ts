// Payload building and JSON: the Rust port's payload combinator tests and
// the OCaml port's float printing, byte for byte.

import assert from "node:assert/strict";
import { test } from "node:test";
import { floatToString, PayloadBuilder, payloadToJson, Value } from "../src/index.ts";

test("section combinators build the expected payload", () => {
  const p = PayloadBuilder.create("metric")
    .sectionFields("counts", [
      ["ok", Value.uint(3)],
      ["err", Value.uint(1)],
    ])
    .sectionObjects(
      "stats",
      [
        ["latency", [10, 42]],
        ["proofs", [1, 2]],
      ] as const,
      (o, [lo, hi]) => o.uint("min", lo).uint("max", hi),
    )
    .finish();
  assert.equal(
    payloadToJson(p),
    '{"event":"metric","counts":{"ok":3,"err":1},"stats":{"latency":{"min":10,"max":42},"proofs":{"min":1,"max":2}}}',
  );
});

test("array combinators build the expected payload", () => {
  const p = PayloadBuilder.create("metric")
    .arrayValues("counts", [Value.uint(1), Value.uint(2), Value.uint(3)])
    .arrayObjects(
      "peers",
      [
        ["peer-a", 12],
        ["peer-b", undefined],
      ] as const,
      (o, [peer, rtt]) =>
        o
          .string("peer_id", peer)
          .fieldOpt("rtt_ms", rtt === undefined ? undefined : Value.uint(rtt)),
    )
    .finish();
  assert.equal(
    payloadToJson(p),
    '{"event":"metric","counts":[1,2,3],"peers":[{"peer_id":"peer-a","rtt_ms":12},{"peer_id":"peer-b"}]}',
  );
});

test("nested arrays and objects in arrays", () => {
  const p = PayloadBuilder.empty()
    .array("a", (a) =>
      a
        .value(Value.null)
        .array((inner) => inner.value(Value.int(-1)).object((o) => o.bool("x", false)))
        .object((o) => o.field("j", Value.rawJson('{"k":[1]}'))),
    )
    .finish();
  assert.equal(payloadToJson(p), '{"a":[null,[-1,{"x":false}],{"j":{"k":[1]}}]}');
});

test("optional fields include only present values", () => {
  const p = PayloadBuilder.create("metric")
    .fieldOpt("present", Value.uint(7))
    .fieldOpt("missing", undefined)
    .finish();
  assert.equal(payloadToJson(p), '{"event":"metric","present":7}');
});

// Fields, then objects, then arrays, whatever order they were added in.
test("fields come before objects and arrays", () => {
  const p = PayloadBuilder.empty()
    .arrayValues("a", [Value.bool(true)])
    .section("s", (s) => s.field("x", Value.null))
    .field("f", Value.int(-2))
    .finish();
  assert.equal(payloadToJson(p), '{"f":-2,"s":{"x":null},"a":[true]}');
});

test("finishing with a dedupe key attaches the key", () => {
  const { dedupeKey } = PayloadBuilder.create("metric")
    .uint("value", 7)
    .finishWithDedupeKey("metric:7");
  assert.equal(dedupeKey, "metric:7");
});

test("a finished builder refuses to change", () => {
  const b = PayloadBuilder.create("e");
  b.finish();
  assert.throws(() => b.uint("x", 1));
  assert.throws(() => b.finish());
});

// Rust's `Display` of an `f64`, which the dump writes.
test("floats print as Rust displays them", () => {
  assert.deepEqual(
    [0.1, 2.0, -3.5, 1e21, 1e-7, 123.456, 0.0, -0.0, 1.0 / 3.0, Infinity, NaN, 1e15].map(
      floatToString,
    ),
    [
      "0.1",
      "2",
      "-3.5",
      "1000000000000000000000",
      "0.0000001",
      "123.456",
      "0",
      "-0",
      "0.3333333333333333",
      "inf",
      "NaN",
      "1000000000000000",
    ],
  );
  assert.deepEqual(
    [-Infinity, 1.5e-10, -2.5e25, 2 ** 60, 5e-324, 1.7976931348623157e308].map(floatToString),
    [
      "-inf",
      "0.00000000015",
      "-25000000000000000000000000",
      "1152921504606847000",
      `0.${"0".repeat(323)}5`,
      `17976931348623157${"0".repeat(292)}`,
    ],
  );
  assert.equal(payloadToJson(PayloadBuilder.empty().float("x", Infinity).finish()), '{"x":null}');
});

test("integers print whole, as u64 and i64", () => {
  const p = PayloadBuilder.empty()
    .uint("max", 0xffff_ffff_ffff_ffffn)
    .int("min", -0x8000_0000_0000_0000n)
    .uint("safe", Number.MAX_SAFE_INTEGER)
    .int("zero", -0)
    .finish();
  assert.equal(
    payloadToJson(p),
    '{"max":18446744073709551615,"min":-9223372036854775808,"safe":9007199254740991,"zero":0}',
  );
  assert.throws(() => Value.uint(-1), RangeError);
  assert.throws(() => Value.uint(2 ** 53), RangeError);
  assert.throws(() => Value.uint(1.5), RangeError);
  assert.throws(() => Value.uint(1n << 64n), RangeError);
  assert.throws(() => Value.int(1n << 63n), RangeError);
});

test("strings escape as the other ports escape them", () => {
  const p = PayloadBuilder.empty().string("s", 'q"b\\n\nr\rt\t\u0000\u001f\u007fé😀').finish();
  assert.equal(payloadToJson(p), '{"s":"q\\"b\\\\n\\nr\\rt\\t\\u0000\\u001f\u007fé😀"}');
  assert.equal(
    payloadToJson(p, "abc"),
    '{"run_id":"abc","s":"q\\"b\\\\n\\nr\\rt\\t\\u0000\\u001f\u007fé😀"}',
  );
  assert.equal(payloadToJson(PayloadBuilder.empty().finish(), "r"), '{"run_id":"r"}');
});

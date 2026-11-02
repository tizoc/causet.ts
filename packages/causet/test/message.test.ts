// Message descriptors: a value's kind is its tag, unless a nested variant
// takes its inner message's; each kind chooses the level and fields logging
// records; a value prints in Rust's Debug form. The guide's messages page
// describes the same in the other ports' terms (derives, a deriver).

import assert from "node:assert/strict";
import { test } from "node:test";
import { Debug, message, never, payloadAs } from "../src/index.ts";
import { payloadKind } from "../src/message.ts";

type LampAction =
  | { readonly kind: "lamp.dim"; readonly percent: number }
  | { readonly kind: "lamp.switch_off" };

const lampAction = message<LampAction>("lamp.action", {
  level: "info",
  levels: { "lamp.switch_off": "warn" },
  fields: { "lamp.dim": ["percent"] },
});

type RoomAction =
  | { readonly kind: "room.lamp"; readonly lamp: LampAction }
  | { readonly kind: "room.open"; readonly door: string; readonly by: string };

const roomAction = message<RoomAction>("room.action", {
  nested: { "room.lamp": { field: "lamp", message: lampAction } },
  fields: { "room.open": ["door", { field: "by", as: "who", display: true }] },
});

test("a kind is the value's tag, and the type's name is its own", () => {
  assert.equal(lampAction.name, "lamp.action");
  assert.equal(lampAction.kind({ kind: "lamp.dim", percent: 40 }), "lamp.dim");
  assert.equal(roomAction.kind({ kind: "room.open", door: "front", by: "ana" }), "room.open");
});

test("a message chooses its level and fields, by type and by kind", () => {
  assert.equal(lampAction.level({ kind: "lamp.dim", percent: 40 }), "info");
  assert.equal(lampAction.level({ kind: "lamp.switch_off" }), "warn");
  assert.deepEqual(lampAction.fields({ kind: "lamp.dim", percent: 40 }), [["percent", "40"]]);
  assert.deepEqual(lampAction.fields({ kind: "lamp.switch_off" }), []);
  // Recorded by their Debug form, unless display; under another name with `as`.
  assert.deepEqual(roomAction.fields({ kind: "room.open", door: "front", by: "ana" }), [
    ["door", '"front"'],
    ["who", "ana"],
  ]);
  assert.equal(roomAction.level({ kind: "room.open", door: "front", by: "ana" }), "debug");
});

test("a nested variant takes its inner message's kind, level and fields", () => {
  const dim: RoomAction = { kind: "room.lamp", lamp: { kind: "lamp.dim", percent: 40 } };
  assert.equal(roomAction.kind(dim), "lamp.dim");
  assert.equal(roomAction.level(dim), "info");
  assert.deepEqual(roomAction.fields(dim), [["percent", "40"]]);
  // The type's name stays the outer one, and it prints as Rust does.
  assert.equal(roomAction.name, "room.action");
  assert.equal(roomAction.debug(dim), "Lamp(Dim { percent: 40 })");
});

test("a kind by hand, for values that carry no tag", () => {
  const pairs = message<readonly [string, number]>("pair", {
    kind: ([name]) => `pair.${name}`,
    debug: ([name, n]) => Debug.tuple("", [Debug.string(name), Debug.int(n)]),
  });
  assert.equal(pairs.kind(["a", 1]), "pair.a");
  assert.equal(pairs.debug(["a", 1]), '("a", 1)');
});

test("a payload is read back only as its own type", () => {
  const payload = { message: lampAction, value: { kind: "lamp.dim", percent: 40 } as LampAction };
  assert.deepEqual(payloadAs(payload, lampAction), { kind: "lamp.dim", percent: 40 });
  assert.equal(payloadAs(payload, roomAction), undefined);
  assert.equal(payloadKind(payload), "lamp.dim");
  assert.throws(() => never.kind(undefined as never), /never/);
});

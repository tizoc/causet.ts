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

type StreamAction =
  | {
      readonly kind: "stream.received";
      readonly frame: { readonly seqNo: number; readonly route: string };
      readonly items: readonly number[];
      readonly epoch: number;
    }
  | { readonly kind: "stream.closed"; readonly why: number };

test("a log field may be worked out from the message, when an observer reads it", () => {
  let read = 0;
  const streamAction = message<StreamAction>("stream.action", {
    fields: {
      "stream.received": [
        { as: "seq", get: (m) => m.frame.seqNo },
        { as: "route", get: (m) => m.frame.route, display: true },
        { as: "quoted", get: (m) => m.frame.route },
        { as: "count", get: (m) => m.items.length },
        "epoch",
        {
          as: "behind",
          get: (m) => {
            read++;
            return m.epoch + 1 < m.frame.seqNo;
          },
        },
        { as: "version", get: () => 2 },
      ],
      // @ts-expect-error: a value worked out needs a name
      "stream.closed": [{ get: (m) => m.why }],
    },
  });
  const received: StreamAction = {
    kind: "stream.received",
    frame: { seqNo: 9, route: "a/b" },
    items: [4, 5],
    epoch: 3,
  };
  assert.equal(streamAction.kind(received), "stream.received");
  assert.equal(read, 0);
  assert.deepEqual(streamAction.fields(received), [
    ["seq", "9"],
    ["route", "a/b"],
    ["quoted", '"a/b"'],
    ["count", "2"],
    ["epoch", "3"],
    ["behind", "true"],
    ["version", "2"],
  ]);
  assert.equal(read, 1);
});

type LinkAction =
  | { readonly kind: "link.up"; readonly peer: number; readonly addr: string; readonly at: number }
  | { readonly kind: "link.down"; readonly peer: number }
  | { readonly kind: "link.seen"; readonly peer: number; readonly at: number }
  | { readonly kind: "link.quiet"; readonly peer: number }
  | { readonly kind: "link.tick" }
  | { readonly kind: "link.lamp"; readonly lamp: LampAction };

test("shared log fields are logged by the kinds that have them", () => {
  const linkAction = message<LinkAction>("link.action", {
    sharedFields: [
      { field: "addr", display: true },
      { field: "peer", as: "id" },
    ],
    fields: { "link.seen": ["at"], "link.quiet": [] },
    nested: { "link.lamp": { field: "lamp", message: lampAction } },
  });
  const fields = (action: LinkAction) => linkAction.fields(action);
  assert.deepEqual(fields({ kind: "link.up", peer: 7, addr: "a:1", at: 3 }), [
    ["addr", "a:1"],
    ["id", "7"],
  ]);
  assert.deepEqual(fields({ kind: "link.down", peer: 7 }), [["id", "7"]]);
  assert.deepEqual(fields({ kind: "link.seen", peer: 7, at: 3 }), [["at", "3"]]);
  assert.deepEqual(fields({ kind: "link.quiet", peer: 7 }), []);
  assert.deepEqual(fields({ kind: "link.tick" }), []);
  assert.deepEqual(fields({ kind: "link.lamp", lamp: { kind: "lamp.dim", percent: 5 } }), [
    ["percent", "5"],
  ]);
  // @ts-expect-error: no kind has the field
  message<LinkAction>("link.action", { sharedFields: ["nowhere"] });
});

test("shared log fields of messages that are not objects", () => {
  const text = message<string>("text", { kind: () => "text.said", sharedFields: ["length"] });
  assert.deepEqual(text.fields("four"), [["length", "4"]]);
  const maybe = message<{ readonly n: number } | number | null | undefined>("maybe", {
    kind: () => "maybe.told",
    sharedFields: ["n"],
  });
  assert.deepEqual(maybe.fields({ n: 1 }), [["n", "1"]]);
  for (const none of [5, null, undefined]) assert.deepEqual(maybe.fields(none), []);
});

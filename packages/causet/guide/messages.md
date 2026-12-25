The causet guide's TypeScript examples for its messages page, run by the
package's doc-test runner (`pnpm --filter causet doctest`). The guide's
pages are in their own repository and show each block here by the name
above it.

<!-- snippet: declare -->
```ts
import assert from "node:assert/strict";
import { message } from "causet";

/** What the kettle can be asked to do. */
type KettleAction =
  | { readonly kind: "kettle.switch_on"; readonly target: number }
  | { readonly kind: "kettle.switch_off" };
const kettleAction = message<KettleAction>("kettle.action");

/** What it asks of its heater. */
type KettleEffect = { readonly kind: "kettle.heater_on" } | { readonly kind: "kettle.heater_off" };
const kettleEffect = message<KettleEffect>("kettle.effect");

/** The thermometer's answer. */
interface Temperature {
  readonly kind: "kettle.temperature";
  readonly celsius: number;
}
const temperature = message<Temperature>("kettle.temperature");

/** What it tells its parent. */
type KettleOutput = { readonly kind: "kettle.boiled" };
const kettleOutput = message<KettleOutput>("kettle.output");

assert.equal(kettleAction.name, "kettle.action");
assert.equal(kettleAction.kind({ kind: "kettle.switch_on", target: 100 }), "kettle.switch_on");
assert.equal(kettleEffect.kind({ kind: "kettle.heater_off" }), "kettle.heater_off");
assert.equal(temperature.kind({ kind: "kettle.temperature", celsius: 20 }), "kettle.temperature");
assert.equal(kettleOutput.kind({ kind: "kettle.boiled" }), "kettle.boiled");
```

<!-- snippet: kinds -->
```ts
import assert from "node:assert/strict";
import { message } from "causet";

/** Each value's kind is its tag, written in full. */
type Heater = { readonly kind: "kettle.heater.warm" } | { readonly kind: "kettle.heater.off" };
const heater = message<Heater>("kettle.heater");

/** A type of one kind carries it too: its own, here, rather than the type's name. */
interface DryAlarm {
  readonly kind: "kettle.dry";
  readonly drySecs: number;
}
const dryAlarm = message<DryAlarm>("kettle.alarm");

assert.equal(heater.kind({ kind: "kettle.heater.warm" }), "kettle.heater.warm");
assert.equal(heater.kind({ kind: "kettle.heater.off" }), "kettle.heater.off");
assert.equal(dryAlarm.kind({ kind: "kettle.dry", drySecs: 3 }), "kettle.dry");
```

<!-- snippet: logging -->
```ts
import assert from "node:assert/strict";
import { message } from "causet";

type DoorAction =
  /** At info, the type's level, with no fields. */
  | { readonly kind: "door.ring" }
  /** At warn, with the person's name by its display form, and never the code. */
  | { readonly kind: "door.unlock"; readonly name: string; readonly code: string };
const doorAction = message<DoorAction>("door.action", {
  level: "info",
  levels: { "door.unlock": "warn" },
  fields: { "door.unlock": [{ field: "name", as: "who", display: true }] },
});

/** At trace, with whether the door is ajar, by its `Debug` form. */
interface DoorSensor {
  readonly kind: "door.sensor";
  readonly ajar: boolean;
  readonly battery: number;
}
const doorSensor = message<DoorSensor>("door.sensor", {
  level: "trace",
  fields: { "door.sensor": ["ajar"] },
});

const unlock: DoorAction = { kind: "door.unlock", name: "Ada", code: "1234" };
assert.equal(doorAction.level({ kind: "door.ring" }), "info");
assert.equal(doorAction.level(unlock), "warn");
assert.deepEqual(doorAction.fields(unlock), [["who", "Ada"]]);
const sensor: DoorSensor = { kind: "door.sensor", ajar: true, battery: 80 };
assert.equal(doorSensor.level(sensor), "trace");
assert.deepEqual(doorSensor.fields(sensor), [["ajar", "true"]]);
```

<!-- snippet: log-values -->
```ts
import assert from "node:assert/strict";
import { message } from "causet";

type SyncAction =
  | { readonly kind: "sync.lost"; readonly peer: number }
  | { readonly kind: "sync.received"; readonly peer: number; readonly blocks: readonly bigint[] }
  | { readonly kind: "sync.ping"; readonly peer: number }
  | { readonly kind: "sync.tick" };
const syncAction = message<SyncAction>("sync.action", {
  // For every kind that has one and lists no fields of its own.
  sharedFields: ["peer"],
  fields: {
    // How many blocks came, rather than all of them.
    "sync.received": [
      "peer",
      { as: "count", get: (m) => m.blocks.length },
      { as: "version", get: () => 2 },
    ],
    // None at all.
    "sync.ping": [],
  },
});

assert.deepEqual(syncAction.fields({ kind: "sync.lost", peer: 7 }), [["peer", "7"]]);
assert.deepEqual(syncAction.fields({ kind: "sync.received", peer: 7, blocks: [1n, 2n] }), [
  ["peer", "7"],
  ["count", "2"],
  ["version", "2"],
]);
assert.deepEqual(syncAction.fields({ kind: "sync.ping", peer: 7 }), []);
assert.deepEqual(syncAction.fields({ kind: "sync.tick" }), []);
```

<!-- snippet: nested -->
```ts
import assert from "node:assert/strict";
import { message } from "causet";

type LampAction =
  | { readonly kind: "lamp.dim"; readonly percent: number }
  | { readonly kind: "lamp.unplug" };
const lampAction = message<LampAction>("lamp.action", {
  levels: { "lamp.dim": "info" },
  fields: { "lamp.dim": ["percent"] },
});

type RoomAction =
  | { readonly kind: "room.vacate" }
  | { readonly kind: "room.lamp"; readonly lamp: LampAction };
const roomAction = message<RoomAction>("room.action", {
  nested: { "room.lamp": { field: "lamp", message: lampAction } },
});

const dim: RoomAction = { kind: "room.lamp", lamp: { kind: "lamp.dim", percent: 40 } };
assert.equal(roomAction.name, "room.action");
assert.equal(roomAction.kind({ kind: "room.vacate" }), "room.vacate");
// The inner message's kind, level and fields; the tag stays the outer one.
assert.equal(roomAction.kind(dim), "lamp.dim");
assert.equal(roomAction.level(dim), "info");
assert.deepEqual(roomAction.fields(dim), [["percent", "40"]]);
assert.equal(roomAction.debug(dim), "Lamp(Dim { percent: 40 })");
```

<!-- snippet: printers -->
```ts
import assert from "node:assert/strict";
import { Debug, debugCustom, message } from "causet";

// A field is printed by its shape: a string quoted, a number as an
// integer, an array as a list, a tagged value as its variant. A value of a
// class prints itself with `[debugCustom]`, here as Rust's newtypes do.
class CupId {
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
  [debugCustom](): string {
    return Debug.tuple("CupId", [Debug.int(this.id)]);
  }
}

class Millilitres {
  readonly ml: number;
  constructor(ml: number) {
    this.ml = ml;
  }
  [debugCustom](): string {
    return Debug.tuple("Millilitres", [Debug.int(this.ml)]);
  }
}

type TeaAction =
  | { readonly kind: "tea.pour"; readonly cup: CupId; readonly amount: Millilitres }
  | { readonly kind: "tea.rinse"; readonly cups: readonly CupId[] };
// Rinse is a tuple variant in Rust, a form no shape tells: the descriptor
// prints it by hand, and every other value by its shape.
const teaAction = message<TeaAction>("tea.action", {
  debug: (a) =>
    a.kind === "tea.rinse"
      ? Debug.tuple("Rinse", [Debug.list(Debug.debugValue, a.cups)])
      : Debug.debugValue(a),
});

// The Effect that carries out a Pour shares its kind and its printed name:
// nothing needs naming apart.
type TeaEffect = { readonly kind: "tea.pour"; readonly cup: CupId };
const teaEffect = message<TeaEffect>("tea.effect");

// A type of one kind is a struct in Rust, whose name its kind does not
// tell: `debugNames` gives it. Fields print in snake case, as Rust names them.
interface SteepTimer {
  readonly kind: "tea.steep";
  readonly cup: CupId;
  readonly steepSecs: number;
}
const steepTimer = message<SteepTimer>("tea.timer", {
  debugNames: { "tea.steep": "SteepTimer" },
});

assert.equal(
  teaAction.debug({ kind: "tea.pour", cup: new CupId(1), amount: new Millilitres(250) }),
  "Pour { cup: CupId(1), amount: Millilitres(250) }",
);
assert.equal(
  teaAction.debug({ kind: "tea.rinse", cups: [new CupId(1), new CupId(2)] }),
  "Rinse([CupId(1), CupId(2)])",
);
assert.equal(teaEffect.debug({ kind: "tea.pour", cup: new CupId(1) }), "Pour { cup: CupId(1) }");
assert.equal(
  steepTimer.debug({ kind: "tea.steep", cup: new CupId(1), steepSecs: 180 }),
  "SteepTimer { cup: CupId(1), steep_secs: 180 }",
);
```

<!-- snippet: by-hand -->
```ts
import assert from "node:assert/strict";
import { Debug, message } from "causet";

/** A thermometer tick, too frequent to log above trace. It carries no tag. */
interface Tick {
  readonly reading: number;
}

const tick = message<Tick>("kettle.tick", {
  kind: () => "kettle.tick",
  level: "trace",
  debug: (t) => Debug.record("Tick", [["reading", Debug.int(t.reading)]]),
});

const reading: Tick = { reading: 21 };
assert.equal(tick.kind(reading), "kettle.tick");
assert.equal(tick.level(reading), "trace");
assert.equal(tick.debug(reading), "Tick { reading: 21 }");
```

<!-- snippet: refused-no-type -->
```ts,compile_fail
import { message } from "causet";

type KettleAction = { readonly kind: "kettle.switch_off" };

// error: Expected 1-2 arguments, but got 0: the type's name is required
export const kettleAction = message<KettleAction>();
```

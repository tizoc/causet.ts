// Node invariants and groups (the Rust port's causet-test tests/invariants.rs,
// as the OCaml port has it): invariants on the Store, their keys, their
// memory across a restart, and groups of nodes whose published views shared
// checks read.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { bugCondition, component, ManualClock, message, rootPath } from "../../src/index.ts";
import { type Config, Group, Node, search } from "../../src/test/index.ts";
import { fails, found } from "./support.ts";

const setLevel = message<{ readonly kind: "level.set"; readonly n: number }>("level.action");

const levelComponent = component<number>()({
  name: "level",
  actions: setLevel,
  reduce(ctx, { n }) {
    if (n === 8) bugCondition("eight");
    ctx.set(n);
  },
});

function level(name: string, session: number): Node<number, undefined> {
  return Node.create(name, levelComponent, {
    state: 0,
    services: undefined,
    session,
    clock: new ManualClock(1_000),
  });
}

function set(node: Node<number, undefined>, n: number): void {
  node.dispatch(node.mount(rootPath(levelComponent)), { kind: "level.set", n });
}

const quick: Partial<Config> = { runs: 50 };

describe("node invariants", () => {
  test("allowBugs does not silence an invariant", () => {
    const node = level("level", 1)
      .allowBugs()
      .check("below ten", (n) => (n < 10 ? undefined : String(n)));
    set(node, 8); // a bug report, allowed
    assert.equal(
      fails(() => set(node, 12)),
      'node level, after root input 2: invariant "below ten": 12',
    );
  });

  test("a violation and a throwing check have their own keys", () => {
    const violated = found(
      search(quick, (rng) => {
        const node = level("level", 1).check("below ten", (n) => (n < 10 ? undefined : String(n)));
        set(node, rng.below(20));
      }),
    );
    assert.equal(violated.key, 'node level: invariant "below ten"');
    assert.deepEqual(violated.choices, [10]);
    const threw = found(
      search(quick, (rng) => {
        const node = level("level", 1).check("fragile", (n) => {
          if (n >= 10) throw new Error(`cannot read ${n}`);
          return undefined;
        });
        set(node, rng.below(20));
      }),
    );
    assert.equal(threw.key, 'node level: invariant "fragile" panicked');
  });

  test("an invariant keeps its memory and hears of a restart first", () => {
    let most = 0;
    const node = level("level", 1).checkWith("never decreases", (n, step) => {
      // This application's policy: the restored State is the new floor.
      if (step.step === "restored") most = n;
      const broken = n < most;
      most = Math.max(most, n);
      return broken ? `${n} after ${most}` : undefined;
    });
    set(node, 5);
    // Restored lower: told first, so no violation.
    node.restart({ state: 2, services: undefined, session: 2 });
    set(node, 3);
    // Its memory came along: 3 is the floor now.
    assert.equal(
      fails(() => set(node, 1)),
      'node level, after root input 3: invariant "never decreases": 1 after 3',
    );
  });
});

// "b never above a", with every step it ran at, by name.
function ordered(group: Group<number>): string[] {
  const seen: string[] = [];
  group.check("b never above a", (views, step) => {
    seen.push(step.step === "added" ? "added" : `${step.node} ${step.step}`);
    const a = views.get("a");
    const b = views.get("b");
    return a !== undefined && b !== undefined && b > a ? `b ${b} > a ${a}` : undefined;
  });
  return seen;
}

describe("groups", () => {
  test("a group check runs on publish and after every member's root input", () => {
    const group = new Group<number>("pair");
    const seen = ordered(group);
    const a = level("a", 1).publish(group, (n) => n);
    const b = level("b", 2).publish(group, (n) => n);
    set(a, 5);
    set(b, 3);
    b.restart({ state: 1, services: undefined, session: 3 });
    assert.deepEqual(seen, [
      "added",
      "a published",
      "b published",
      "a settled",
      "b settled",
      "b restarted",
    ]);

    // A missing member is undefined: once `a` is gone, nothing bounds `b`.
    // Rust drops the nodes; here they close.
    a.close();
    b.close();
    const again = level("b", 4).publish(group, (n) => n);
    set(again, 9);
  });

  test("a group failure names the group and when", () => {
    const group = new Group<number>("pair");
    ordered(group);
    const a = level("a", 1).publish(group, (n) => n);
    const b = level("b", 2).publish(group, (n) => n);
    set(a, 5);
    assert.equal(
      fails(() => set(b, 6)),
      'group pair, after a root input of b: invariant "b never above a": b 6 > a 5',
    );
  });

  test("group keys tell two groups apart", () => {
    const f = found(
      search(quick, (rng) => {
        const left = new Group<number>("left");
        const right = new Group<number>("right");
        ordered(left);
        ordered(right);
        const a = level("a", 1)
          .publish(left, (n) => n)
          .publish(right, (n) => n + 10);
        const b = level("b", 2)
          .publish(left, (n) => n)
          .publish(right, (n) => n);
        set(a, rng.below(20));
        set(b, rng.below(20));
      }),
    );
    assert.equal(f.key, 'group left: invariant "b never above a"');
    assert.deepEqual(f.choices, [0, 1], "a = 0, then b = 1: above a on the left only");
  });

  test("a node publishes once per group", () => {
    const group = new Group<number>("pair");
    level("a", 1).publish(group, (n) => n);
    assert.equal(
      fails(() => level("a", 2).publish(group, (n) => n)),
      'group pair: node "a" has already published',
    );
  });

  test("a node in two groups has each group's check run once, on its new view", () => {
    const left = new Group<number>("left");
    const right = new Group<number>("right");
    const latest: [number, number] = [0, 0];
    let runs = 0;
    for (const [group, mine] of [
      [left, 0],
      [right, 1],
    ] as const) {
      group.check("views agree", (views, step) => {
        const n = views.get("a");
        if (n !== undefined && step.step === "settled") {
          runs++;
          latest[mine] = n;
        }
        return undefined;
      });
    }
    const a = level("a", 1)
      .publish(left, (n) => n)
      .publish(right, (n) => n);
    set(a, 4);
    assert.deepEqual([latest, runs], [[4, 4], 2], "once per group, each on the new view");
  });
});

// The checks compare outputs structurally unless given `equal`, as the
// other ports do. They once compared printed forms, which drop what printing
// leaves out: a kind's namespace (`shop.ready` and `network.ready` both
// print as `Ready`) and how a field's name is written.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { checkRestarts, Projector, structuralEqual } from "../../src/projection/index.ts";
import { Rng } from "../../src/test/index.ts";

// Each instance derives its own output from the same record: the check
// must find that the two passes differ.
function differing(outputs: readonly unknown[]) {
  let instances = 0;
  return (): Projector<number, unknown> => {
    const output = outputs[Math.min(instances++, outputs.length - 1)];
    const projector = new Projector<number, unknown>((t) => t);
    projector.add({ name: "ready", process: () => [output] });
    return projector;
  };
}

describe("the checks' default equality", () => {
  test("outputs that differ only in a kind's namespace differ", () => {
    const fresh = differing([
      { kind: "shop.ready", n: 1 },
      { kind: "network.ready", n: 1 },
    ]);
    const result = checkRestarts(fresh, [0], []);
    assert.ok(!result.ok, "the passes differ");
    assert.equal(result.error.restart, undefined);
  });

  test("outputs that differ only in how a field's name is written differ", () => {
    const result = checkRestarts(differing([{ dialSecs: 1 }, { dial_secs: 1 }]), [0], []);
    assert.ok(!result.ok);
  });

  test("equal outputs made apart are equal", () => {
    const result = checkRestarts(
      differing([
        { kind: "shop.ready", at: new Map([["a", [1, 2]]]), seen: new Set([{ id: 1 }]) },
        { kind: "shop.ready", at: new Map([["a", [1, 2]]]), seen: new Set([{ id: 1 }]) },
      ]),
      [0],
      [],
    );
    assert.ok(result.ok);
  });

  test("a hole equals only a hole, and a Map's entries match key and value together", () => {
    assert.ok(!structuralEqual(new Array(1), [7]));
    assert.ok(!structuralEqual([7], new Array(1)));
    assert.ok(!structuralEqual(new Array(1), [undefined]), "a hole is not undefined");
    assert.ok(structuralEqual(new Array(2), new Array(2)));
    const a = new Map([
      [{ id: 1 }, "a"],
      [{ id: 1 }, "b"],
    ]);
    const b = new Map([
      [{ id: 1 }, "b"],
      [{ id: 1 }, "a"],
    ]);
    assert.ok(structuralEqual(a, b));
    assert.ok(!structuralEqual(a, new Map([...a.keys()].map((k) => [k, "a"]))));
  });

  test("numbers compare as Rust's PartialEq and OCaml's = do", () => {
    assert.ok(!structuralEqual(Number.NaN, Number.NaN));
    assert.ok(structuralEqual(-0, 0));
    assert.ok(structuralEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2])));
    assert.ok(!structuralEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3])));
    assert.ok(!structuralEqual(new Date(1), new Date(2)));
    assert.ok(!structuralEqual([1], { 0: 1, length: 1 }), "an array is no object");
  });
});

// Generated values: plain data of the shapes outputs have. `flip` is the
// index of the leaf that is changed, if any: the same seed with and without
// a flip makes two values that differ in that one place. Whether a sparse
// array's slot is a hole counts as a leaf. `order` picks the order Maps and
// Sets are filled in, and nothing else: the same seed with another `order`
// makes an equal value, filled in another order.
function generate(rng: Rng, flip: number, order: Rng): unknown {
  let leaf = 0;
  const kinds = ["shop.ready", "network.ready", "shop.done"];
  const leafOf = (): unknown => {
    const flipped = leaf++ === flip;
    switch (rng.below(5)) {
      case 0:
        return rng.between(-2, 2) + (flipped ? 10 : 0);
      case 1: {
        const kind = kinds[rng.below(kinds.length)] as string;
        return flipped ? `${kind}!` : kind;
      }
      case 2:
        return flipped !== rng.chance(1, 2);
      case 3:
        return flipped ? null : undefined;
      default:
        return flipped ? "x" : 7n;
    }
  };
  const shuffled = <T>(items: T[]): T[] => {
    for (let i = items.length - 1; i > 0; i--) {
      const j = order.below(i + 1);
      [items[i], items[j]] = [items[j] as T, items[i] as T];
    }
    return items;
  };
  const value = (depth: number): unknown => {
    if (depth >= 3) return leafOf();
    switch (rng.below(8)) {
      case 0:
        return Array.from({ length: rng.below(3) }, () => value(depth + 1));
      case 1: {
        const kind = leafOf();
        return { kind, n: value(depth + 1), dialSecs: value(depth + 1) };
      }
      case 2:
        return new Map(
          shuffled(Array.from({ length: rng.below(3) }, (_, i) => [`k${i}`, value(depth + 1)])),
        );
      case 3:
        return new Set(
          shuffled(Array.from({ length: rng.below(3) }, () => ({ id: value(depth + 1) }))),
        );
      case 4:
        // Keys that are often equal objects, with values of their own.
        return new Map(
          shuffled(
            Array.from({ length: rng.below(4) }, () => [{ id: rng.below(2) }, value(depth + 1)]),
          ),
        );
      case 5: {
        const sparse: unknown[] = new Array(rng.below(4));
        for (let i = 0; i < sparse.length; i++) {
          const filled = rng.chance(1, 2) !== (leaf++ === flip);
          if (filled) sparse[i] = value(depth + 1);
        }
        return sparse;
      }
      default:
        return leafOf();
    }
  };
  return value(0);
}

describe("structural equality on generated values", () => {
  test("agrees with Node's deep equality, and a change in any one place is seen", () => {
    let changed = 0;
    for (let seed = 1; seed <= 2_000; seed++) {
      const a = generate(new Rng(seed), -1, new Rng(seed + 2_000_000));
      const again = generate(new Rng(seed), -1, new Rng(seed + 3_000_000));
      assert.ok(isDeepStrictEqual(a, again), `seed ${seed}: made twice, Node's view`);
      assert.ok(structuralEqual(a, again), `seed ${seed}: made twice, filled in another order`);
      const flip = new Rng(seed + 1_000_000).below(6);
      const b = generate(new Rng(seed), flip, new Rng(seed + 4_000_000));
      const deep = isDeepStrictEqual(a, b);
      assert.equal(structuralEqual(a, b), deep, `seed ${seed}, leaf ${flip}`);
      if (!deep) changed++;
    }
    assert.ok(changed > 500, `only ${changed} values changed`);
  });
});

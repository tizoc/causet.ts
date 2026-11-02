// Sorted maps and sets, for State. The order a component iterates its State
// in decides the order of its Outputs, Effects and request IDs, so it must
// not depend on the order things were inserted in: the other ports keep such
// tables in ordered maps (Rust's BTreeMap, OCaml's Map), and these keep their
// entries sorted by a comparison given when the table is made. A `Map`
// iterates in insertion order instead. Like the rest of State they are
// values: every change returns a new one, in a sorted array, since the tables
// a component keeps are small and a copy keeps every older State intact.

import { debugCustom, debugValue } from "./debug.ts";

/** Orders two keys: negative when `a` comes first, zero when they are the same key, positive after. */
export type Compare<K> = (a: K, b: K) => number;

/** A key with a natural order: a number, a bigint or a string. */
export type NaturalKey = number | bigint | string;

// A UTF-16 code unit moved so that units compare as the code points they
// encode: surrogates (code points from U+10000) above U+E000..U+FFFF.
function codePointRank(unit: number): number {
  if (unit < 0xd800) return unit;
  return unit < 0xe000 ? unit + 0x2000 : unit - 0x800;
}

function compareStrings(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return codePointRank(x) - codePointRank(y);
  }
  return a.length - b.length;
}

/**
 * The natural order: numbers and bigints by value, strings by code point (as
 * Rust orders a `String` and OCaml a `string` of UTF-8, not by UTF-16 code
 * unit as `<` does). Branded numbers and strings are included. Two keys of
 * different types, or a `NaN`, have no order and are refused.
 */
export function naturalOrder<K extends NaturalKey>(a: K, b: K): number {
  if (typeof a === "string" && typeof b === "string") return compareStrings(a, b);
  if (typeof a !== typeof b) {
    throw new TypeError(`causet: no natural order between ${typeof a} and ${typeof b}`);
  }
  if (a < b) return -1;
  if (a > b) return 1;
  if (a === b) return 0;
  throw new RangeError("causet: NaN has no natural order");
}

/**
 * A map from keys to values, kept and iterated in key order, whatever the
 * order of insertion. Keys are found by the comparison, not by identity, so
 * two equal `RequestId`s are one key.
 *
 * It is a value: `set` and `delete` return a new map and leave this one as
 * it was, so a State holding one stays intact when the next is made from it.
 * A change copies the table, which suits the small tables a State keeps.
 *
 * `assert.deepStrictEqual` compares two maps by their entries, and
 * `JSON.stringify` writes them as `[key, value]` pairs.
 */
export class SortedMap<K, V> implements Iterable<readonly [K, V]> {
  readonly #compare: Compare<K>;
  // Private to TypeScript only: a `#` field is one `deepStrictEqual` does
  // not compare, and two maps holding different entries were equal.
  private readonly sortedKeys: readonly K[];
  private readonly sortedValues: readonly V[];

  private constructor(compare: Compare<K>, keys: readonly K[], values: readonly V[]) {
    this.#compare = compare;
    this.sortedKeys = keys;
    this.sortedValues = values;
  }

  /**
   * A map with nothing in it, ordered by `compare`; without one, by the
   * natural order of its keys (numbers, bigints or strings).
   */
  static empty<K extends NaturalKey, V>(): SortedMap<K, V>;
  static empty<K, V>(compare: Compare<K>): SortedMap<K, V>;
  static empty<K, V>(compare?: Compare<K>): SortedMap<K, V> {
    return new SortedMap<K, V>(compare ?? (naturalOrder as Compare<unknown>), [], []);
  }

  // The position of `key`, or where it would go as (-position - 1).
  #find(key: K): number {
    let lo = 0;
    let hi = this.sortedKeys.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const c = this.#compare(this.sortedKeys[mid] as K, key);
      if (c === 0) return mid;
      if (c < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return -lo - 1;
  }

  /** How many entries it holds. */
  get size(): number {
    return this.sortedKeys.length;
  }

  /** Whether it holds nothing. */
  isEmpty(): boolean {
    return this.sortedKeys.length === 0;
  }

  /** The value at `key`, if it is there. */
  get(key: K): V | undefined {
    const at = this.#find(key);
    return at >= 0 ? this.sortedValues[at] : undefined;
  }

  /** Whether `key` is there. */
  has(key: K): boolean {
    return this.#find(key) >= 0;
  }

  /** The map with `key` set to `value`. */
  set(key: K, value: V): SortedMap<K, V> {
    const at = this.#find(key);
    const keys = this.sortedKeys.slice();
    const values = this.sortedValues.slice();
    if (at >= 0) {
      values[at] = value;
    } else {
      keys.splice(-at - 1, 0, key);
      values.splice(-at - 1, 0, value);
    }
    return new SortedMap(this.#compare, keys, values);
  }

  /** The map without `key`; itself when `key` is not in it. */
  delete(key: K): SortedMap<K, V> {
    const at = this.#find(key);
    if (at < 0) return this;
    const keys = this.sortedKeys.slice();
    const values = this.sortedValues.slice();
    keys.splice(at, 1);
    values.splice(at, 1);
    return new SortedMap(this.#compare, keys, values);
  }

  /** The keys, in order. */
  keys(): readonly K[] {
    return this.sortedKeys;
  }

  /** The values, in key order. */
  values(): readonly V[] {
    return this.sortedValues;
  }

  /** The entries, in key order. */
  *[Symbol.iterator](): IterableIterator<readonly [K, V]> {
    for (let i = 0; i < this.sortedKeys.length; i++) {
      yield [this.sortedKeys[i] as K, this.sortedValues[i] as V];
    }
  }

  /** The first entry in key order for which `f` holds. */
  find(f: (key: K, value: V) => boolean): readonly [K, V] | undefined {
    for (let i = 0; i < this.sortedKeys.length; i++) {
      if (f(this.sortedKeys[i] as K, this.sortedValues[i] as V))
        return [this.sortedKeys[i] as K, this.sortedValues[i] as V];
    }
    return undefined;
  }

  /** Whether the two hold the same keys, with values `equal` says are the same. */
  equals(other: SortedMap<K, V>, equal: (a: V, b: V) => boolean): boolean {
    if (other.size !== this.size) return false;
    for (let i = 0; i < this.sortedKeys.length; i++) {
      if (this.#compare(this.sortedKeys[i] as K, other.sortedKeys[i] as K) !== 0) return false;
      if (!equal(this.sortedValues[i] as V, other.sortedValues[i] as V)) return false;
    }
    return true;
  }

  /** For `JSON.stringify`: the entries in key order, as `[key, value]` pairs. */
  toJSON(): Array<readonly [K, V]> {
    return [...this];
  }

  /** As Rust prints a `BTreeMap`: `{k: v, …}`. */
  [debugCustom](): string {
    const parts: string[] = [];
    for (let i = 0; i < this.sortedKeys.length; i++) {
      parts.push(`${debugValue(this.sortedKeys[i])}: ${debugValue(this.sortedValues[i])}`);
    }
    return `{${parts.join(", ")}}`;
  }
}

/**
 * A set, kept and iterated in order, whatever the order of insertion; items
 * are found by the comparison, not by identity. A value, as `SortedMap` is:
 * `add`, `delete` and `filter` return a new set and leave this one as it was.
 *
 * `assert.deepStrictEqual` compares two sets by their items, and
 * `JSON.stringify` writes them as a list.
 */
export class SortedSet<T> implements Iterable<T> {
  // Private to TypeScript only, as `SortedMap`'s entries are.
  private readonly items: SortedMap<T, true>;

  private constructor(map: SortedMap<T, true>) {
    this.items = map;
  }

  /**
   * A set with nothing in it, ordered by `compare`; without one, by the
   * natural order of its items (numbers, bigints or strings).
   */
  static empty<T extends NaturalKey>(): SortedSet<T>;
  static empty<T>(compare: Compare<T>): SortedSet<T>;
  static empty<T>(compare?: Compare<T>): SortedSet<T> {
    return new SortedSet(SortedMap.empty<T, true>(compare ?? (naturalOrder as Compare<T>)));
  }

  /** How many items it holds. */
  get size(): number {
    return this.items.size;
  }

  /** Whether it holds nothing. */
  isEmpty(): boolean {
    return this.items.isEmpty();
  }

  /** Whether `item` is in it. */
  has(item: T): boolean {
    return this.items.has(item);
  }

  /** The set with `item` in it; itself when it already was. */
  add(item: T): SortedSet<T> {
    return this.items.has(item) ? this : new SortedSet(this.items.set(item, true));
  }

  /** The set without `item`; itself when `item` is not in it. */
  delete(item: T): SortedSet<T> {
    const map = this.items.delete(item);
    return map === this.items ? this : new SortedSet(map);
  }

  /** The set of the items for which `f` holds. */
  filter(f: (item: T) => boolean): SortedSet<T> {
    let set: SortedSet<T> = this;
    for (const item of this) if (!f(item)) set = set.delete(item);
    return set;
  }

  /** The items, in order. */
  values(): readonly T[] {
    return this.items.keys();
  }

  /** The items, in order. */
  [Symbol.iterator](): IterableIterator<T> {
    return this.items.keys()[Symbol.iterator]();
  }

  /** For `JSON.stringify`: the items, in order. */
  toJSON(): readonly T[] {
    return this.items.keys();
  }

  /** As Rust prints a `BTreeSet`: `{a, …}`. */
  [debugCustom](): string {
    return `{${this.items
      .keys()
      .map((item) => debugValue(item))
      .join(", ")}}`;
  }
}

// A report's content: a JSON object of fields, then objects (sections),
// then arrays, written in that order, as the Rust port writes its pooled
// payloads and the OCaml port its trees. Integers keep Rust's two kinds,
// unsigned and signed, since a report's hash tells them apart.

/**
 * One value in a payload. Integers are `uint` (Rust's `u64`) or `int`
 * (Rust's `i64`): a `number` when it is a safe integer, or a `bigint` for
 * the full 64-bit range. A `float` that is not finite is written as `null`.
 * `rawJson` is serialized JSON, written as is.
 */
export type Value =
  | { readonly type: "null" }
  | { readonly type: "bool"; readonly value: boolean }
  | { readonly type: "uint"; readonly value: number | bigint }
  | { readonly type: "int"; readonly value: number | bigint }
  | { readonly type: "float"; readonly value: number }
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "rawJson"; readonly value: string };

/** A field of a payload: a key and its value. */
export interface Field {
  readonly key: string;
  readonly value: Value;
}

/** A nested object of a payload, under its key. */
export interface Section {
  readonly key: string;
  readonly payload: Payload;
}

/** An array of a payload, under its key. */
export interface ArrayField {
  readonly key: string;
  readonly items: readonly Item[];
}

/** An element of an array: a value, an object or an array. */
export type Item =
  | Value
  | { readonly type: "object"; readonly payload: Payload }
  | { readonly type: "array"; readonly items: readonly Item[] };

/**
 * A finished payload: a JSON object whose fields come first, then its
 * objects, then its arrays, each in the order they were added. Keys are not
 * checked for repeats.
 */
export interface Payload {
  readonly fields: readonly Field[];
  readonly sections: readonly Section[];
  readonly arrays: readonly ArrayField[];
}

// ---------------------------------------------------------------------------
// Values

const NULL: Value = Object.freeze({ type: "null" });
const TRUE: Value = Object.freeze({ type: "bool", value: true });
const FALSE: Value = Object.freeze({ type: "bool", value: false });
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const I64_MIN = -0x8000_0000_0000_0000n;
const I64_MAX = 0x7fff_ffff_ffff_ffffn;

function uint(n: number | bigint): Value {
  if (typeof n === "bigint") {
    if (n < 0n || n > U64_MAX) throw new RangeError(`Value.uint: ${n} is not a u64`);
  } else if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`Value.uint: ${n} is not a non-negative safe integer`);
  }
  // -0 would print and aggregate as -0; Rust's integers have no such thing.
  return { type: "uint", value: n === 0 ? 0 : n };
}

function int(n: number | bigint): Value {
  if (typeof n === "bigint") {
    if (n < I64_MIN || n > I64_MAX) throw new RangeError(`Value.int: ${n} is not an i64`);
  } else if (!Number.isSafeInteger(n)) {
    throw new RangeError(`Value.int: ${n} is not a safe integer`);
  }
  return { type: "int", value: n === 0 ? 0 : n };
}

/**
 * Makes values. Integers are checked when made: a `number` must be a safe
 * integer (non-negative for `uint`), and a `bigint` must fit Rust's `u64`
 * or `i64`; anything else throws a `RangeError`.
 */
export const Value = Object.freeze({
  /** JSON's `null`. */
  null: NULL,
  /** A boolean. */
  bool: (b: boolean): Value => (b ? TRUE : FALSE),
  /** An unsigned integer, Rust's `u64`. */
  uint,
  /** A signed integer, Rust's `i64`. */
  int,
  /** A float, Rust's `f64`; written as `null` when not finite. */
  float: (x: number): Value => ({ type: "float", value: x }),
  /** A string. */
  string: (s: string): Value => ({ type: "string", value: s }),
  /** Serialized JSON, written as is: the caller makes sure it is valid. */
  rawJson: (json: string): Value => ({ type: "rawJson", value: json }),
});

/**
 * A float as Rust's `Display` prints it: the shortest digits that read back
 * as the same number, never in exponent form, with no `.0` on a whole
 * number; `NaN`, `inf` and `-inf` when not finite, and `-0` for negative
 * zero.
 */
export function floatToString(x: number): string {
  if (Number.isNaN(x)) return "NaN";
  if (x === Number.POSITIVE_INFINITY) return "inf";
  if (x === Number.NEGATIVE_INFINITY) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  // JavaScript prints the same shortest digits as Rust, and pads a large
  // whole number with zeros as Rust does; only its exponent form differs.
  const s = String(x);
  const e = s.indexOf("e");
  if (e < 0) return s;
  const negative = s.charCodeAt(0) === 45;
  const mantissa = s.slice(negative ? 1 : 0, e);
  const exponent = Number(s.slice(e + 1));
  const digits = mantissa.replace(".", "");
  const n = digits.length;
  let body: string;
  if (exponent >= 0) {
    body =
      exponent + 1 >= n
        ? digits + "0".repeat(exponent + 1 - n)
        : `${digits.slice(0, exponent + 1)}.${digits.slice(exponent + 1)}`;
  } else {
    body = `0.${"0".repeat(-exponent - 1)}${digits}`;
  }
  return negative ? `-${body}` : body;
}

/**
 * A value as a number, as metric aggregation reads one: a boolean is 0 or
 * 1, an integer its nearest float, and text or `null` is none.
 */
export function valueToNumber(value: Value): number | undefined {
  switch (value.type) {
    case "bool":
      return value.value ? 1 : 0;
    case "uint":
    case "int":
      return Number(value.value);
    case "float":
      return value.value;
    default:
      return undefined;
  }
}

/**
 * A value as text, as aggregation groups count it: none for `null` and raw
 * JSON.
 */
export function valueToText(value: Value): string | undefined {
  switch (value.type) {
    case "null":
    case "rawJson":
      return undefined;
    case "bool":
      return value.value ? "true" : "false";
    case "uint":
    case "int":
      return String(value.value);
    case "float":
      return floatToString(value.value);
    case "string":
      return value.value;
  }
}

// ---------------------------------------------------------------------------
// Reading

/** The first field called `key`. */
export function findField(payload: Payload, key: string): Value | undefined {
  for (const f of payload.fields) if (f.key === key) return f.value;
  return undefined;
}

/** The first object called `name`. */
export function findSection(payload: Payload, name: string): Payload | undefined {
  for (const s of payload.sections) if (s.key === name) return s.payload;
  return undefined;
}

/** The first array called `name`. */
export function findArray(payload: Payload, name: string): readonly Item[] | undefined {
  for (const a of payload.arrays) if (a.key === name) return a.items;
  return undefined;
}

/** The payload's first `event` field, when it is a string. */
export function eventOf(payload: Payload): string | undefined {
  for (const f of payload.fields) {
    if (f.key === "event") return f.value.type === "string" ? f.value.value : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Building

// Most payloads have no objects or no arrays: they share this one until
// their first.
const EMPTY: readonly never[] = Object.freeze([]);

/**
 * A payload being built. Each method appends and returns the builder; a
 * builder makes one payload, and is finished by `finish` or
 * `finishWithDedupeKey`, after which it refuses to change.
 *
 * @example
 * const payload = PayloadBuilder.create("rpc_failed")
 *   .string("peer", "12D3KooWQk")
 *   .uint("code", 503)
 *   .finish();
 */
export class PayloadBuilder {
  private fields: Field[] = [];
  private sections: Section[] = EMPTY as never[];
  private arrays: ArrayField[] = EMPTY as never[];
  private finished = false;

  /** A payload with no fields yet. */
  static empty(): PayloadBuilder {
    return new PayloadBuilder();
  }

  /** A payload whose first field, `event`, holds `event`. */
  static create(event: string): PayloadBuilder {
    const b = new PayloadBuilder();
    b.fields.push({ key: "event", value: Value.string(event) });
    return b;
  }

  /** Appends a field. */
  field(key: string, value: Value): this {
    this.check();
    this.fields.push({ key, value });
    return this;
  }

  /** Appends the field when there is a value. */
  fieldOpt(key: string, value: Value | undefined): this {
    return value === undefined ? this : this.field(key, value);
  }

  /** Appends a string field. */
  string(key: string, s: string): this {
    return this.field(key, Value.string(s));
  }

  /** Appends an unsigned integer field. */
  uint(key: string, n: number | bigint): this {
    return this.field(key, Value.uint(n));
  }

  /** Appends a signed integer field. */
  int(key: string, n: number | bigint): this {
    return this.field(key, Value.int(n));
  }

  /** Appends a float field. */
  float(key: string, x: number): this {
    return this.field(key, Value.float(x));
  }

  /** Appends a boolean field. */
  bool(key: string, b: boolean): this {
    return this.field(key, Value.bool(b));
  }

  /** Adds the object `name`, filled by `fill`. */
  section(name: string, fill: (object: PayloadBuilder) => void): this {
    this.check();
    const object = new PayloadBuilder();
    fill(object);
    if (this.sections.length === 0) this.sections = [];
    this.sections.push({ key: name, payload: object.finish() });
    return this;
  }

  /** Adds the object `name` holding one field per pair. */
  sectionFields(name: string, pairs: Iterable<readonly [string, Value]>): this {
    return this.section(name, (object) => {
      for (const [k, v] of pairs) object.field(k, v);
    });
  }

  /**
   * Adds the object `name` holding, for each `[key, item]`, an object `key`
   * that `fill` fills from `item`.
   */
  sectionObjects<T>(
    name: string,
    entries: Iterable<readonly [string, T]>,
    fill: (object: PayloadBuilder, item: T) => void,
  ): this {
    return this.section(name, (object) => {
      for (const [k, item] of entries) object.section(k, (inner) => fill(inner, item));
    });
  }

  /** Adds the array `name`, filled by `fill`. */
  array(name: string, fill: (array: ArrayBuilder) => void): this {
    this.check();
    const array = new ArrayBuilder();
    fill(array);
    if (this.arrays.length === 0) this.arrays = [];
    this.arrays.push({ key: name, items: array.finish() });
    return this;
  }

  /** Adds the array `name` holding `values`. */
  arrayValues(name: string, values: Iterable<Value>): this {
    return this.array(name, (array) => {
      for (const v of values) array.value(v);
    });
  }

  /** Adds the array `name` holding one object per item, filled by `fill`. */
  arrayObjects<T>(
    name: string,
    items: Iterable<T>,
    fill: (object: PayloadBuilder, item: T) => void,
  ): this {
    return this.array(name, (array) => {
      for (const item of items) array.object((object) => fill(object, item));
    });
  }

  /** Ends building. */
  finish(): Payload {
    this.check();
    this.finished = true;
    return { fields: this.fields, sections: this.sections, arrays: this.arrays };
  }

  /**
   * Ends building, with `key` as the report's dedupe key: pass both to
   * `makeReport`.
   */
  finishWithDedupeKey(key: string): { readonly payload: Payload; readonly dedupeKey: string } {
    return { payload: this.finish(), dedupeKey: key };
  }

  private check(): void {
    if (this.finished) throw new Error("PayloadBuilder: already finished");
  }
}

/** An array being built, by `PayloadBuilder.array`. */
export class ArrayBuilder {
  private readonly items: Item[] = [];

  /** Appends a value. */
  value(value: Value): this {
    this.items.push(value);
    return this;
  }

  /** Appends an object, filled by `fill`. */
  object(fill: (object: PayloadBuilder) => void): this {
    const object = new PayloadBuilder();
    fill(object);
    this.items.push({ type: "object", payload: object.finish() });
    return this;
  }

  /** Appends an array, filled by `fill`. */
  array(fill: (array: ArrayBuilder) => void): this {
    const array = new ArrayBuilder();
    fill(array);
    this.items.push({ type: "array", items: array.items });
    return this;
  }

  /** @internal */
  finish(): readonly Item[] {
    return this.items;
  }
}

// ---------------------------------------------------------------------------
// JSON

// The characters a JSON string escapes, as the other ports do: the quote,
// the backslash and the control characters.
// biome-ignore lint/suspicious/noControlCharactersInRegex: JSON escapes exactly the control characters.
const NEEDS_ESCAPE = /["\\\u0000-\u001f]/;

/** `s` as a JSON string, escaped as the other ports escape it. */
export function jsonString(s: string): string {
  if (!NEEDS_ESCAPE.test(s)) return `"${s}"`;
  let out = '"';
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let escaped: string;
    if (c === 34) escaped = '\\"';
    else if (c === 92) escaped = "\\\\";
    else if (c === 10) escaped = "\\n";
    else if (c === 13) escaped = "\\r";
    else if (c === 9) escaped = "\\t";
    else if (c < 0x20) escaped = `\\u00${c < 0x10 ? "0" : ""}${c.toString(16)}`;
    else continue;
    out += s.slice(start, i) + escaped;
    start = i + 1;
  }
  return `${out + s.slice(start)}"`;
}

function valueJson(value: Value): string {
  switch (value.type) {
    case "null":
      return "null";
    case "bool":
      return value.value ? "true" : "false";
    case "uint":
    case "int":
      return String(value.value);
    case "float":
      return Number.isFinite(value.value) ? floatToString(value.value) : "null";
    case "string":
      return jsonString(value.value);
    case "rawJson":
      return value.value;
  }
}

// The members of the object, each preceded by a comma when `comma` is set
// or it is not the first.
function membersJson(payload: Payload, comma: boolean): string {
  let s = "";
  let sep = comma;
  for (const f of payload.fields) {
    s += `${sep ? "," : ""}${jsonString(f.key)}:${valueJson(f.value)}`;
    sep = true;
  }
  for (const o of payload.sections) {
    s += `${sep ? "," : ""}${jsonString(o.key)}:${objectJson(o.payload)}`;
    sep = true;
  }
  for (const a of payload.arrays) {
    s += `${sep ? "," : ""}${jsonString(a.key)}:${itemsJson(a.items)}`;
    sep = true;
  }
  return s;
}

function objectJson(payload: Payload): string {
  return `{${membersJson(payload, false)}}`;
}

function itemsJson(items: readonly Item[]): string {
  let s = "[";
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Item;
    if (i > 0) s += ",";
    if (item.type === "object") s += objectJson(item.payload);
    else if (item.type === "array") s += itemsJson(item.items);
    else s += valueJson(item);
  }
  return `${s}]`;
}

/**
 * The payload as one JSON object, written as the other ports write it,
 * byte for byte once encoded as UTF-8; with `runId`, that field comes first.
 */
export function payloadToJson(payload: Payload, runId?: string): string {
  if (runId === undefined) return objectJson(payload);
  return `{"run_id":${jsonString(runId)}${membersJson(payload, true)}}`;
}

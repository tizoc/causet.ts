// Printers in Rust's `Debug` form, for messages and for anything that must
// print as the Rust port does: `Add { item: "tea", price: 4 }`, `Some(3)`,
// `[1, 2]`, strings quoted and escaped. A message descriptor carries a
// printer built from these; `debugValue` is the default, which reads a
// value's shape.

/**
 * A method a value can define to print itself in Rust's `Debug` form, such
 * as `RequestId` and `Pending` do.
 */
export const debugCustom: unique symbol = Symbol("causet.debug");

/** A value that prints itself. */
export interface DebugPrintable {
  [debugCustom](): string;
}

function escapeCodePoint(c: string): string {
  switch (c) {
    case '"':
      return '\\"';
    case "\\":
      return "\\\\";
    case "\n":
      return "\\n";
    case "\r":
      return "\\r";
    case "\t":
      return "\\t";
    case "\0":
      return "\\0";
    default: {
      const code = c.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f ? `\\u{${code.toString(16)}}` : c;
    }
  }
}

/** A string as Rust's `Debug` prints a `&str`: quoted, with `"`, `\` and control characters escaped. */
export function string(s: string): string {
  let out = '"';
  for (const c of s) out += escapeCodePoint(c);
  return `${out}"`;
}

/** A character as Rust's `Debug` prints a `char`: `'a'`, `'\''`. */
export function char(c: string): string {
  if (c === "'") return "'\\''";
  if (c === '"') return "'\"'";
  return `'${escapeCodePoint(c)}'`;
}

/** A whole number, as Rust prints an integer. */
export function int(n: number | bigint): string {
  return typeof n === "bigint" ? n.toString() : Number.isInteger(n) ? n.toFixed(0) : String(n);
}

/** A float as Rust prints an `f64`: shortest digits that read back, `.0` on whole numbers. */
export function float(x: number): string {
  if (Number.isNaN(x)) return "NaN";
  if (x === Number.POSITIVE_INFINITY) return "inf";
  if (x === Number.NEGATIVE_INFINITY) return "-inf";
  const abs = Math.abs(x);
  // Rust switches to an exponent outside [1e-4, 1e16), JavaScript outside
  // [1e-6, 1e21): the exponent form is Rust's, written without a `+`.
  if (abs !== 0 && (abs >= 1e16 || abs < 1e-4)) return x.toExponential().replace("e+", "e");
  if (Number.isInteger(x)) return `${x.toFixed(0)}.0`;
  return String(x);
}

/** `true` or `false`. */
export function bool(b: boolean): string {
  return b ? "true" : "false";
}

/** A value nothing can print, such as a function: `_`. */
export function opaque(_: unknown): string {
  return "_";
}

/** Rust's `Option`: `None` for `undefined`, else `Some(…)` of the value printed by `item`. */
export function option<T>(item: (value: T) => string, value: T | undefined): string {
  return value === undefined ? "None" : `Some(${item(value)})`;
}

/** A list as Rust prints a `Vec`: `[a, b]`. */
export function list<T>(item: (value: T) => string, values: Iterable<T>): string {
  const parts: string[] = [];
  for (const v of values) parts.push(item(v));
  return `[${parts.join(", ")}]`;
}

/** A tuple variant or tuple struct: `Name(a, b)`, each item already printed. */
export function tuple(name: string, items: readonly string[]): string {
  return `${name}(${items.join(", ")})`;
}

/** A struct or struct variant: `Name { a: 1, b: 2 }`, or `Name` alone with no fields. */
export function record(name: string, fields: ReadonlyArray<readonly [string, string]>): string {
  if (fields.length === 0) return name;
  return `${name} { ${fields.map(([label, value]) => `${label}: ${value}`).join(", ")} }`;
}

/**
 * A kind's last segment in CamelCase, the name Rust gives the variant:
 * `cart.checked_out` is `CheckedOut`.
 */
export function variantName(kind: string): string {
  const last = kind.slice(kind.lastIndexOf(".") + 1);
  let out = "";
  let upper = true;
  for (const c of last) {
    if (c === "_") {
      upper = true;
    } else {
      out += upper ? c.toUpperCase() : c;
      upper = false;
    }
  }
  return out;
}

const isCapital = (c: number): boolean => c >= 65 && c <= 90;
const isSmall = (c: number): boolean => c >= 97 && c <= 122;
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const hasCapital = /[A-Z]/;

// Names already converted. A program's field names are few; the bound keeps
// objects printed with keys of their own, such as a table keyed by name,
// from growing it without end.
const snakeNames = new Map<string, string>();

/**
 * A field's name as the Rust port spells it, in snake case: `targetCelsius`
 * is `target_celsius`, `peerID` is `peer_id`, `utf8Bytes` is `utf8_bytes`,
 * and a name with no capital is kept. A capital starts a word after a small
 * letter or a digit, or, ending a run of capitals, before a small letter.
 */
export function fieldName(name: string): string {
  if (!hasCapital.test(name)) return name;
  const known = snakeNames.get(name);
  if (known !== undefined) return known;
  let snake = "";
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (!isCapital(c)) {
      snake += name[i];
      continue;
    }
    const before = name.charCodeAt(i - 1);
    if (
      isSmall(before) ||
      isDigit(before) ||
      (isCapital(before) && isSmall(name.charCodeAt(i + 1)))
    ) {
      snake += "_";
    }
    snake += String.fromCharCode(c + 32);
  }
  if (snakeNames.size < 1024) snakeNames.set(name, snake);
  return snake;
}

// An object's fields but its `kind` tag, in order, each under its name in
// snake case and printed by its shape.
function fieldsOf(value: object): Array<readonly [string, string]> {
  const tagged = typeof (value as { kind?: unknown }).kind === "string";
  const fields: Array<readonly [string, string]> = [];
  for (const key of Object.keys(value)) {
    if (key === "kind" && tagged) continue;
    fields.push([fieldName(key), debugValue((value as Record<string, unknown>)[key])]);
  }
  return fields;
}

/**
 * A tagged value as the variant `name`: what `debugValue` prints for it,
 * `Name { field: … }`, under the name given rather than the one its kind
 * tells.
 */
export function variant(name: string, value: object): string {
  return record(name, fieldsOf(value));
}

/**
 * Any value in Rust's `Debug` form, read from its shape: a value that prints
 * itself (`[debugCustom]`); strings, numbers (whole numbers as integers),
 * bigints and booleans; `undefined` and `null` as `None`; arrays as lists;
 * a `Map` as `{k: v}` and a `Set` as `{a, b}`; an object with a string
 * `kind` as the variant that kind names, `Name { field: … }`, its other
 * fields in order; any other object as `{ field: … }`. Fields print under
 * their names in snake case (`fieldName`), as the Rust port names them. A
 * message whose values need another form gives its descriptor a printer of
 * its own.
 */
export function debugValue(value: unknown): string {
  switch (typeof value) {
    case "string":
      return string(value);
    case "number":
      return int(value);
    case "bigint":
      return value.toString();
    case "boolean":
      return bool(value);
    case "undefined":
      return "None";
    case "function":
    case "symbol":
      return "_";
    default:
      break;
  }
  if (value === null) return "None";
  const custom = (value as Partial<DebugPrintable>)[debugCustom];
  if (typeof custom === "function") return custom.call(value);
  if (Array.isArray(value)) return list(debugValue, value);
  if (value instanceof Map) {
    const parts: string[] = [];
    for (const [k, v] of value) parts.push(`${debugValue(k)}: ${debugValue(v)}`);
    return `{${parts.join(", ")}}`;
  }
  if (value instanceof Set) {
    const parts: string[] = [];
    for (const v of value) parts.push(debugValue(v));
    return `{${parts.join(", ")}}`;
  }
  const kind = (value as { kind?: unknown }).kind;
  if (typeof kind === "string") return variant(variantName(kind), value as object);
  const fields = fieldsOf(value as object);
  return fields.length === 0 ? "{}" : `{ ${fields.map(([k, v]) => `${k}: ${v}`).join(", ")} }`;
}

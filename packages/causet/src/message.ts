// Message descriptors. A message is a discriminated union whose tag is its
// kind: `{ kind: "cart.add"; item: string; price: number } | { kind:
// "cart.checkout" }`. `message<CartAction>("cart.action", …)` gives its
// descriptor: the type's name, which is never guessed, and how to read a
// value's kind, log level, logged fields and Rust `Debug` form. The
// descriptor is also the type's identity at run time: each `message(…)`
// call makes a unique object, and the kernel checks a payload's descriptor
// with `===`, as the OCaml port checks a type witness.

import { debugValue, fieldName, variant, variantName } from "./debug.ts";

/** The level logging records a message at. */
export type Level = "trace" | "debug" | "info" | "warn" | "error";

/** A logged field: its name and its value, printed. */
export type LogField = readonly [name: string, value: string];

/**
 * A message type's descriptor. A value of `Message<T>` describes every value
 * of `T`. Its methods are written as methods so that a `Message<CartAction>`
 * is also a `Message<unknown>`, as payloads and observers see it.
 */
export interface Message<T> {
  /** The type's name, as logs, statistics and observers show it, such as `cart.action`. */
  readonly name: string;
  /** A value's kind, such as `cart.add`. */
  kind(value: T): string;
  /** The level logging records a value at. */
  level(value: T): Level;
  /** The fields logging records for a value. */
  fields(value: T): readonly LogField[];
  /** A value in Rust's `Debug` form: `Add { item: "tea", price: 4 }`. */
  debug(value: T): string;
}

/** The kinds a union of tagged values can have. */
export type KindOf<T> = T extends { readonly kind: infer K extends string } ? K : never;

/** The variant of `T` whose kind is `K`. */
export type VariantOf<T, K> = Extract<T, { readonly kind: K }>;

/**
 * A field logging records: the field's name, recorded in snake case as the
 * Rust port names it (`targetCelsius` as `target_celsius`), or
 * `{ field, as, display }` to record it under another name or by its
 * display form (a string unquoted, anything else by `String(value)`)
 * instead of its `Debug` form. `{ as, get, display }` records what `get`
 * works out from the message, `{ as: "count", get: (m) => m.items.length }`:
 * it needs a name, and `get` runs only when an observer reads the fields.
 */
export type FieldSpec<V> =
  | (keyof V & string)
  | { readonly field: keyof V & string; readonly as?: string; readonly display?: boolean }
  | {
      readonly as: string;
      readonly get: (message: V) => unknown;
      readonly display?: boolean;
      readonly field?: undefined;
    };

/** The names of the fields that any variant of `T` has. */
export type FieldNameOf<T> = T extends unknown ? keyof T & string : never;

/** A variant that holds a message of another type, whose kind, level and fields it takes. */
export interface Nested {
  /** The field that holds the inner message. */
  readonly field: string;
  /** The inner message's descriptor. */
  readonly message: Message<unknown>;
}

/** What a descriptor is made from. Plain objects here are authoring syntax only. */
export interface MessageOptions<T> {
  /** The level of every value; `debug` unless given. */
  readonly level?: Level;
  /** The level of each kind, which wins over `level`. */
  readonly levels?: { readonly [K in KindOf<T>]?: Level };
  /** The fields logging records for each kind; those of `sharedFields` it has unless given, so `[]` for none. */
  readonly fields?: { readonly [K in KindOf<T>]?: ReadonlyArray<FieldSpec<VariantOf<T, K>>> };
  /** The fields logging records for every kind that has them and lists none of its own in `fields`. */
  readonly sharedFields?: ReadonlyArray<
    | FieldNameOf<T>
    | { readonly field: FieldNameOf<T>; readonly as?: string; readonly display?: boolean }
  >;
  /** The variants that hold a message of another type, by their tag. */
  readonly nested?: { readonly [K in KindOf<T>]?: Nested };
  /**
   * The name a variant prints under, by its tag, where the Rust port's is
   * not the kind's last segment in CamelCase: `{ "cart.emptied": "Clear" }`
   * for Rust's `#[causet(kind = "cart.emptied")] Clear`, or a struct's name
   * for a type of one kind, such as `{ "kettle.dry": "DryAlarm" }`.
   */
  readonly debugNames?: { readonly [K in KindOf<T>]?: string };
  /** A printer by hand, for values whose `Debug` form their shape does not tell. */
  readonly debug?: (value: T) => string;
  /** A value's kind by hand, for a type whose values carry no `kind` tag. */
  readonly kind?: (value: T) => string;
}

interface CompiledField {
  /** The field it reads, unless `get` works its value out. */
  readonly field: string;
  readonly get: ((message: unknown) => unknown) | undefined;
  readonly name: string;
  readonly display: boolean;
}

type AnyFieldSpec = FieldSpec<Record<string, unknown>>;

function compileField(spec: AnyFieldSpec): CompiledField {
  if (typeof spec === "string") {
    return { field: spec, get: undefined, name: fieldName(spec), display: false };
  }
  const display = spec.display ?? false;
  if (spec.field === undefined) {
    return {
      field: "",
      get: spec.get as (message: unknown) => unknown,
      name: spec.as,
      display,
    };
  }
  return { field: spec.field, get: undefined, name: spec.as ?? fieldName(spec.field), display };
}

function logField(spec: CompiledField, value: unknown): LogField {
  const v =
    spec.get === undefined ? (value as Record<string, unknown>)[spec.field] : spec.get(value);
  return [spec.name, spec.display ? (typeof v === "string" ? v : String(v)) : debugValue(v)];
}

const noFields: readonly LogField[] = Object.freeze([]);

// A descriptor's functions are closures, not methods reading `this`, so
// that `cartAction.debug` can be handed around as a plain function.
function describe<T>(name: string, options: MessageOptions<T>): Message<T> {
  const typeLevel = options.level ?? "debug";
  const levels = new Map(Object.entries(options.levels ?? {}) as Array<[string, Level]>);
  const fieldSpecs = new Map<string, readonly CompiledField[]>();
  for (const [kind, specs] of Object.entries(options.fields ?? {})) {
    fieldSpecs.set(kind, (specs as readonly AnyFieldSpec[]).map(compileField));
  }
  const shared = ((options.sharedFields ?? []) as readonly AnyFieldSpec[]).map(compileField);
  const nested = new Map(Object.entries(options.nested ?? {}) as Array<[string, Nested]>);
  const byHand = options.kind;
  const printer = options.debug;
  const debugNames = new Map(Object.entries(options.debugNames ?? {}) as Array<[string, string]>);

  // The value's tag: its variant. For a nested variant the kind is the inner
  // message's, so the tag is read apart from the kind.
  const tag = (value: T): string => (value as { readonly kind: string }).kind;

  const inner = (value: T): { readonly nested: Nested; readonly value: unknown } | undefined => {
    if (nested.size === 0) return undefined;
    const n = nested.get(tag(value));
    if (n === undefined) return undefined;
    return { nested: n, value: (value as Record<string, unknown>)[n.field] };
  };

  const kind = (value: T): string => {
    if (byHand !== undefined) return byHand(value);
    if (nested.size !== 0) {
      const i = inner(value);
      if (i !== undefined) return i.nested.message.kind(i.value);
    }
    return tag(value);
  };

  return {
    name,
    kind,
    level(value: T): Level {
      const i = inner(value);
      if (i !== undefined) return i.nested.message.level(i.value);
      if (levels.size === 0) return typeLevel;
      return levels.get(kind(value)) ?? typeLevel;
    },
    fields(value: T): readonly LogField[] {
      const i = inner(value);
      if (i !== undefined) return i.nested.message.fields(i.value);
      if (fieldSpecs.size !== 0) {
        const specs = fieldSpecs.get(kind(value));
        if (specs !== undefined) return specs.map((spec) => logField(spec, value));
      }
      if (shared.length === 0) return noFields;
      // A message may be a string or another value that is not an object.
      const holder = Object(value) as object;
      return shared.filter((spec) => spec.field in holder).map((spec) => logField(spec, value));
    },
    debug(value: T): string {
      if (printer !== undefined) return printer(value);
      const named = debugNames.size === 0 ? undefined : debugNames.get(tag(value));
      const i = inner(value);
      if (i !== undefined) {
        return `${named ?? variantName(tag(value))}(${i.nested.message.debug(i.value)})`;
      }
      if (named !== undefined) return variant(named, value as object);
      return debugValue(value);
    },
  };
}

/**
 * A message type's descriptor. Its name is required: it is never guessed
 * from the TypeScript type, so renaming the type changes no log or
 * statistic, and every port can give the message the same name.
 *
 * ```ts
 * type CartAction = { kind: "cart.add"; item: string; price: number } | { kind: "cart.checkout" };
 * const cartAction = message<CartAction>("cart.action", { fields: { "cart.add": ["item"] } });
 * ```
 */
export function message<T extends { readonly kind: string }>(
  name: string,
  options?: MessageOptions<T>,
): Message<T>;
/** A descriptor for values that carry no `kind` tag: their kind is given by hand. */
export function message<T>(
  name: string,
  options: MessageOptions<T> & { readonly kind: (value: T) => string },
): Message<T>;
export function message<T>(name: string, options: MessageOptions<T> = {}): Message<T> {
  return describe(name, options);
}

/**
 * The type with no values: the Effects or Outputs of a component that has
 * none. Nothing can make one, so its methods are never called.
 */
export const never: Message<never> = message<never>("never", {
  kind: () => {
    throw new Error("causet: a value of the never message");
  },
  debug: () => "_",
});

/** Whether the descriptor is `never`'s. */
export function isNever(m: Message<unknown>): boolean {
  return m === never;
}

/**
 * A message of some type, with its descriptor: what observers, held Events
 * and a child call recorded under a `Harness` carry.
 */
export interface Payload {
  /** The value's descriptor. */
  readonly message: Message<unknown>;
  /** The value. */
  readonly value: unknown;
}

/** The payload's value, if it is of the type `m` describes; `undefined` otherwise. */
export function payloadAs<T>(payload: Payload, m: Message<T>): T | undefined {
  return payload.message === m ? (payload.value as T) : undefined;
}

/** The payload in Rust's `Debug` form, by its descriptor's printer. */
export function debugPayload(payload: Payload): string {
  return payload.message.debug(payload.value);
}

/** The payload's kind. */
export function payloadKind(payload: Payload): string {
  return payload.message.kind(payload.value);
}

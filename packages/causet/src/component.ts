// Components and what they are written with: lenses, child slots, paths,
// and the contexts their code runs with. The kernel (kernel.ts) runs them.

import type { Reply } from "./bus.ts";
import type { RequestId, Timestamp } from "./ids.ts";
import type { Message, Payload } from "./message.ts";
import { never as neverMessage } from "./message.ts";
import type { Meta } from "./meta.ts";

// ---------------------------------------------------------------------------
// Lenses

/** A pair of accessors from a parent's State to a child's. */
export interface Lens<P, C> {
  get(parent: P): C;
  set(parent: P, child: C): P;
}

/**
 * A lens whose child may be absent: a child mounted on an optional field.
 * While `get` finds nothing, every Action sent to the child is refused as
 * `absent`.
 */
export interface OptionalLens<P, C> {
  readonly optional: true;
  get(parent: P): C | undefined;
  set(parent: P, child: C): P;
}

/** A lens from accessors. */
export function lens<P, C>(get: (parent: P) => C, set: (parent: P, child: C) => P): Lens<P, C> {
  return { get, set };
}

/** A lens whose child may be absent: `get` returns `undefined` when it is. */
export function optionalLens<P, C>(
  get: (parent: P) => C | undefined,
  set: (parent: P, child: C) => P,
): OptionalLens<P, C> {
  return { optional: true, get, set };
}

/**
 * A lens on one field of an object State, which it copies on write:
 * `field<ShopState, "cart">("cart")`, or `field("cart")` where the lens's
 * type is expected.
 */
export function field<P, K extends keyof P>(key: K): Lens<P, P[K]> {
  return {
    get: (parent) => parent[key],
    set: (parent, child) => ({ ...parent, [key]: child }),
  };
}

/** The whole value: a child that shares its parent's State. */
export function identityLens<P>(): Lens<P, P> {
  return { get: (parent) => parent, set: (_, child) => child };
}

// ---------------------------------------------------------------------------
// Results

/** What an inline child call did: its reducer ran, or its admission refused the Action. */
export type Outcome = "reduced" | "refused";

/**
 * What a dispatch did: the Action ran with everything it caused, or its
 * admission refused it. `faulted` only from an Effect's dispatch, after its
 * handler caught the throw of an earlier one: the Store faulted, and nothing
 * ran; a Store call returns the fault as an error instead.
 */
export type DispatchOutcome = "executed" | "disabled" | "faulted";

// ---------------------------------------------------------------------------
// Contexts

/**
 * A reducer's context: first it reads and changes the component's State,
 * makes request IDs and calls children inline; then it emits. The order is
 * checked as the reducer runs: a change after the first emission, or any
 * use after the reducer returned, throws, which faults the Store.
 */
// biome-ignore lint/correctness/noUnusedVariables: Svc names the component's Service.
export interface Ctx<S, Svc, A, E, O, F = undefined> {
  /** This execution's metadata. */
  readonly meta: Meta;
  /**
   * What the parent's slot computed for this Action (`ChildBinding.facts`),
   * for a component that reads facts. Reading it throws, which faults the
   * Store, when nothing supplied it. In a Store, `freeze` rules that out for
   * a component that declares it (`readsFacts`); under a `Harness`, the test
   * supplies it (`Harness.facts`).
   */
  readonly facts: F;
  /** The component's State: the one it started with, or the last one set. */
  readonly state: S;
  /**
   * Sets the component's State; only before the first emission. In a Store
   * it reaches the Store's State as the reducer returns, or throws: a throw
   * after it keeps it, since a fault rolls nothing back.
   */
  set(state: S): void;
  /** Sets the State to `f` of it. */
  update(f: (state: S) => S): void;
  /** A request ID unique in this execution, shared with children called inline; only before the first emission. */
  newRequest(): RequestId;
  /**
   * Runs the child's admission and reducer inside this execution, and
   * writes its new State back into this component's. It makes no execution
   * of its own; it is how a parent learns of a refusal. Only before the
   * first emission.
   *
   * The child's checks run first, in a Store's order: its State is there,
   * its root guard (only when this is the root's context, the one that
   * holds the whole State; see `Registry.admit`), the slot guard, its own
   * `isEnabled`. Then the slot computes the child's facts, if it reads any,
   * from this component's State as changed so far. An exception thrown in any
   * of these, or in the child's reducer, propagates through this call to the caller like any exception in this
   * reducer; uncaught, it faults the Store. A check or a facts function that
   * returns a promise throws here too.
   */
  reduceChild<C extends AnyComponent>(slot: Child<S, C>, action: ActionOf<C>): Outcome;
  /** Queues an Action for this component, admitted when its turn comes. From here on the State is read-only. */
  emitAction(action: A): void;
  /** Queues an Effect for this component's handler. */
  emitEffect(effect: E): void;
  /** Reports an Output to the parent, whose lowerer turns it into Actions in place. */
  emitOutput(output: O): void;
  /** Queues an Action for a child, admitted when its turn comes. */
  toChild<C extends AnyComponent>(slot: Child<S, C>, action: ActionOf<C>): void;
}

/**
 * An Effect handler's context: read-only State, its Service, synchronous
 * dispatch, and reply routes. Using it after the handler returned throws.
 */
// biome-ignore lint/correctness/noUnusedVariables: E and O name the component's other types.
export interface EffectCtx<S, Svc, A, E, O> {
  readonly meta: Meta;
  /** The component's State now; `undefined` when it is absent. */
  readonly state: S | undefined;
  /** The component's Service, projected from the Store's by the slots' Service projections. */
  readonly service: Svc;
  /**
   * Runs an Action of this component at once, with everything it causes,
   * after its admission. A throw in that work faults the Store as it leaves
   * this call, whether or not the handler catches it: the fault is the
   * throw's, with its place. A handler that catches it finds the Store
   * faulted: a later `dispatch` runs nothing and returns `faulted`, the bus
   * is closed, and as the handler returns, the rest of the root input is
   * dropped and the Store call returns the fault.
   */
  dispatch(action: A): DispatchOutcome;
  /**
   * A reply route for the work this Effect starts. It throws when the
   * component does not adapt Events of the type `message` describes.
   */
  reply<Ev>(message: Message<Ev>): Reply<Ev>;
}

/**
 * What a lowerer or an Event adapter emits Actions through: those of its
 * component, whose Actions are `A` and whose State is `S`, and those of the
 * component's children.
 */
export interface Port<A, S> {
  /** Queues an Action for the port's component. */
  emitAction(action: A): void;
  /**
   * Queues an Action for the child at `slot`, without one of the port's own
   * component to forward it: for an Output or Event that another child acts
   * on and this component has nothing to decide or record about. The child's
   * guards and `isEnabled` check it as its turn comes, as they check any
   * queued Action; its origin is the Output or Event.
   */
  toChild<C extends AnyComponent>(slot: Child<S, C>, action: ActionOf<C>): void;
}

/** What a component's `register` declares its children and the Events it adapts through. */
// biome-ignore lint/correctness/noUnusedVariables: E and O name the component's other types.
export interface Registrar<S, Svc, A, E, O> {
  /**
   * Declares the child at `slot`: its State projected by `lens`, its Service
   * by `service` (needed when it, or a child below it, has Effects); a
   * `guard` on every route into it, reading this component's State; the
   * `facts` it reads, required when it reads any; and the lowerer for its
   * Outputs, required when it has any.
   */
  child<C extends AnyComponent>(slot: Child<S, C>, binding: ChildBinding<S, Svc, A, C>): void;
  /** Declares that this component adapts Events of the type `message` describes into its Actions. */
  event<Ev>(message: Message<Ev>, adapt: (event: Ev, port: Port<A, S>) => void): void;
}

/** How a parent binds a child slot: a component that reads facts needs `facts`, and no other takes them. */
export type ChildBinding<S, Svc, A, C extends AnyComponent> = SlotBinding<S, Svc, A, C> &
  ([FactsOf<C>] extends [undefined]
    ? { readonly facts?: undefined }
    : { readonly facts: ComputeFacts<S, C> });

/**
 * Computes a child's facts from its parent's State, for each Action admitted
 * to the child, just before its reducer runs; for an inline call
 * (`Ctx.reduceChild`), from the parent's State as its reducer has changed it
 * so far. Pure, like a guard.
 *
 * A component sees only its own State. What else a transition depends on (a
 * sibling's State, the chain's tip) its parent can read, so the slot tells
 * it. That holds on every route, the component's own queued Actions and its
 * Events' included, so facts are never stale, as a copy carried in a queued
 * Action can be.
 *
 * **Facts are inputs, not answers.** They are computed before the reducer
 * changes anything, so whatever the slot works out from this component's own
 * State is out of date once the reducer changes that State. Give the
 * sibling's side of the question (the tip, a flag, a count) and let the
 * reducer combine it with its State when it is ready to; no other component
 * can change until the reducer ends, so the sibling's side stays true:
 *
 * ```ts
 * const worker = component<WorkerState, undefined, { readonly limit: number }>()({
 *   name: "worker",
 *   actions: workerAction,
 *   readsFacts: true,
 *   reduce(ctx, { job }) {
 *     const running = ctx.state.running.filter((j) => j !== job);
 *     ctx.set({ running, idle: running.length < ctx.facts.limit });
 *   },
 * });
 *
 * // In the parent's `register`. Not "may another start?": that depends on
 * // what the reducer is about to change.
 * r.child(workerSlot, { lens: field("worker"), facts: (app) => ({ limit: app.limit }) });
 * ```
 *
 * **Facts are computed for every admitted Action**, so keep them cheap:
 * flags, counts, hashes, a part of the State as it is. When only some
 * Actions need more, match on the Action. A look-up that is large, or that
 * needs what the reducer has just worked out, belongs to the component that
 * holds the data: send it an Output.
 */
export type ComputeFacts<S, C extends AnyComponent> = (
  state: S,
  action: ActionOf<C>,
  now: Timestamp,
) => FactsOf<C>;

/** What every slot's binding has. */
export interface SlotBinding<S, Svc, A, C extends AnyComponent> {
  readonly lens: Lens<S, StateOf<C>> | OptionalLens<S, StateOf<C>>;
  readonly service?: (service: Svc) => ServiceOf<C>;
  readonly guard?: (state: S, action: ActionOf<C>, now: Timestamp) => boolean;
  readonly onOutput?: (output: OutputOf<C>, port: Port<A, S>, slot: Child<S, C>) => void;
}

// ---------------------------------------------------------------------------
// Components

/** What a component is made from. */
export interface ComponentDef<S, Svc, A, E, O, F = undefined> {
  /** Its name, for messages about it. */
  readonly name: string;
  /** Its Actions' descriptor. */
  readonly actions: Message<A>;
  /** Its Effects' descriptor; `never` when it has none. */
  readonly effects?: Message<E>;
  /** Its Outputs' descriptor; `never` when it has none. */
  readonly outputs?: Message<O>;
  /**
   * Whether its reducer reads facts (`Ctx.facts`), which its slot computes:
   * required, and `true`, when `F` is named. The type alone would not tell
   * `freeze`, which reports a slot and a component that disagree.
   */
  readonly readsFacts?: boolean;
  /** Its own admission check, against the State and time of the moment; admits by default. */
  readonly isEnabled?: (state: S, action: A, now: Timestamp) => boolean;
  /** Runs for each admitted Action. */
  readonly reduce: (ctx: Ctx<S, Svc, A, E, O, F>, action: A, meta: Meta) => void;
  /** Runs its Effects. */
  readonly handle?: (ctx: EffectCtx<S, Svc, A, E, O>, effect: E, meta: Meta) => void;
  /** Declares its children and the Events it adapts. */
  readonly register?: (r: Registrar<S, Svc, A, E, O>) => void;
}

/** What a component's definition says about facts, by whether it names any. */
export type ReadsFacts<F> = [F] extends [undefined]
  ? { readonly readsFacts?: false }
  : { readonly readsFacts: true };

/**
 * A component with State `S`, Service `Svc`, Actions `A`, Effects `E` and
 * Outputs `O`, which reads the facts `F`, if any: a reusable state machine, mounted wherever a parent declares
 * a slot for it. Its functions are declared as methods, so that a component
 * of any types is also an `AnyComponent`, as the kernel keeps them.
 */
export interface Component<S, Svc, A, E, O, F = undefined> {
  readonly name: string;
  readonly actions: Message<A>;
  readonly effects: Message<E>;
  readonly outputs: Message<O>;
  /** Whether its reducer reads facts, which its slot must then compute. */
  readonly readsFacts: boolean;
  isEnabled?(state: S, action: A, now: Timestamp): boolean;
  reduce(ctx: Ctx<S, Svc, A, E, O, F>, action: A, meta: Meta): void;
  handle?(ctx: EffectCtx<S, Svc, A, E, O>, effect: E, meta: Meta): void;
  register?(r: Registrar<S, Svc, A, E, O>): void;
}

// biome-ignore lint/suspicious/noExplicitAny: the kernel keeps components of every type together.
export type AnyComponent = Component<any, any, any, any, any, any>;

// A component's six types, read off it.
type TypesOf<C> =
  C extends Component<infer S, infer Svc, infer A, infer E, infer O, infer F>
    ? {
        readonly s: S;
        readonly svc: Svc;
        readonly a: A;
        readonly e: E;
        readonly o: O;
        readonly f: F;
      }
    : never;
/** A component's State type. */
export type StateOf<C> = TypesOf<C>["s"];
/** A component's Service type. */
export type ServiceOf<C> = TypesOf<C>["svc"];
/** A component's Action type. */
export type ActionOf<C> = TypesOf<C>["a"];
/** A component's Effect type. */
export type EffectOf<C> = TypesOf<C>["e"];
/** A component's Output type. */
export type OutputOf<C> = TypesOf<C>["o"];
/** The type of the facts a component reads; `undefined` when it reads none. */
export type FactsOf<C> = TypesOf<C>["f"];

/**
 * A component. TypeScript cannot infer a State or a Service from the
 * reducer, so they are named first, and everything else is inferred from
 * the definition:
 *
 * ```ts
 * const cart = component<CartState>()({
 *   name: "cart",
 *   actions: cartAction,
 *   outputs: cartOutput,
 *   isEnabled: (state, action) => action.kind !== "cart.checkout" || state.items.length > 0,
 *   reduce(ctx, action) { … },
 * });
 * ```
 *
 * A component with no Effects leaves `effects` and `handle` out; its
 * Service still names what its children's Service projections read from.
 *
 * One whose reducer needs to know something of the rest of the application
 * names those facts third and sets `readsFacts`; the slot that holds it
 * computes them (`ComputeFacts`).
 */
export function component<S, Svc = undefined, F = undefined>(): <A, E = never, O = never>(
  def: ComponentDef<S, Svc, A, E, O, F> & ReadsFacts<F>,
) => Component<S, Svc, A, E, O, F> {
  return (def) => ({
    name: def.name,
    actions: def.actions,
    effects: def.effects ?? (neverMessage as Message<never>),
    outputs: def.outputs ?? (neverMessage as Message<never>),
    readsFacts: def.readsFacts ?? false,
    reduce: def.reduce,
    ...(def.isEnabled === undefined ? {} : { isEnabled: def.isEnabled }),
    ...(def.handle === undefined ? {} : { handle: def.handle }),
    ...(def.register === undefined ? {} : { register: def.register }),
  });
}

// ---------------------------------------------------------------------------
// Slots and paths

/**
 * A slot of a parent whose State is `P`, holding the component `C`: the
 * child's path is its parent's plus `/name`. Only contexts of a component
 * of State `P` accept it.
 */
export class Child<P, C extends AnyComponent> {
  readonly name: string;
  readonly component: C;
  /** Keeps `P` invariant: only `P`'s contexts accept the slot. */
  declare readonly __parent: (parent: P) => P;

  /** @internal Use `child`. */
  static make<P, C extends AnyComponent>(name: string, component: C): Child<P, C> {
    return new Child(name, component);
  }

  private constructor(name: string, component: C) {
    this.name = name;
    this.component = component;
  }
}

/**
 * A slot named `name` holding `component`, for a parent of State `P`:
 * `const cartSlot = child<ShopState>()("cart", cart)`.
 */
export function child<P>(): <C extends AnyComponent>(name: string, component: C) => Child<P, C> {
  return (name, component) => Child.make(name, component);
}

/** A component's path from the root, through slot names; resolved once against a Protocol. */
export class Path<C extends AnyComponent> {
  /** The slot names from the root down. */
  readonly names: readonly string[];
  readonly component: C;
  /** The component the path starts at, which `Registry.admit` checks is the root. */
  readonly root: AnyComponent;

  /** @internal Use `rootPath` and `child`. */
  static make<C extends AnyComponent>(
    names: readonly string[],
    component: C,
    root: AnyComponent,
  ): Path<C> {
    return new Path(names, component, root);
  }

  private constructor(names: readonly string[], component: C, root: AnyComponent) {
    this.names = names;
    this.component = component;
    this.root = root;
  }

  /** The path of the child at `slot`. */
  child<D extends AnyComponent>(slot: Child<StateOf<C>, D>): Path<D> {
    return Path.make([...this.names, slot.name], slot.component, this.root);
  }
}

/** The path of the root mount, `/`. */
export function rootPath<C extends AnyComponent>(component: C): Path<C> {
  return Path.make([], component, component);
}

/** A call to a child, recorded rather than run under a `Harness`. */
export interface ChildCall {
  readonly slot: string;
  readonly kind: string;
  readonly payload: Payload;
}

/** What a reducer emitted under a `Harness`, in order. */
export type Emission<A, E, O> =
  | { readonly kind: "action"; readonly action: A }
  | { readonly kind: "effect"; readonly effect: E }
  | { readonly kind: "output"; readonly output: O }
  /** Recorded; the reducer is told `reduced`. */
  | { readonly kind: "inlineChild"; readonly call: ChildCall }
  | { readonly kind: "toChild"; readonly call: ChildCall };

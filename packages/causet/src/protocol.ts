// The mounted tree: the Registry components register into, with the
// application's root guards, the Protocol it freezes into with its
// problems, mounts with their paths and xxh3 identities, and the
// constructors of the Event bus a Protocol's Store drains.

import { Held, Inbox, Lanes, Sink } from "./bus.ts";
import type {
  ActionOf,
  AnyComponent,
  Child,
  ChildBinding,
  Component,
  Lens,
  OptionalLens,
  Path,
  Port,
  Registrar,
  StateOf,
} from "./component.ts";
import {
  ignoreRejection,
  isThenable,
  type Problem,
  problemMessage,
  type ResolveError,
} from "./errors.ts";
import type { InstanceId, SessionId, Timestamp } from "./ids.ts";
import { isNever, type Message } from "./message.ts";
import { xxh3 } from "./xxh3.ts";

// What a lens's `get` returns for a child that is absent: apart from every
// value a State can take, `undefined` included.
export const absent: unique symbol = Symbol("causet.absent");

export interface ErasedLens {
  get(parent: unknown): unknown;
  set(parent: unknown, child: unknown): unknown;
}

function eraseLens(l: Lens<unknown, unknown> | OptionalLens<unknown, unknown>): ErasedLens {
  if ("optional" in l && l.optional) {
    return {
      get: (p) => {
        const c = l.get(p);
        return c === undefined ? absent : c;
      },
      set: (p, c) => l.set(p, c),
    };
  }
  return { get: (p) => l.get(p), set: (p, c) => l.set(p, c) };
}

type Adapter = (event: unknown, port: Port<unknown, unknown>) => void;

/** A root guard, erased: the whole State, the mount's own, its Action and the time. */
type RootGuard = (root: unknown, own: unknown, action: unknown, now: Timestamp) => boolean;

// One mount: a component's place in the tree.
export interface MountDef {
  readonly path: string;
  readonly instance: InstanceId;
  /** The parent's index; -1 for the root. */
  readonly parent: number;
  /** The mounts from the root's child down to this one. */
  chain: readonly number[];
  readonly component: AnyComponent;
  readonly hasEffects: boolean;
  readonly children: Map<string, number>;
  readonly lens: ErasedLens | undefined;
  readonly service: ((service: unknown) => unknown) | undefined;
  readonly guard: ((parent: unknown, action: unknown, now: Timestamp) => boolean) | undefined;
  /** The application's guard on this mount, reading the whole State (`Registry.admit`). */
  readonly rootGuard: RootGuard | undefined;
  /** Computes the facts of the component, when it reads any, from the parent's State. */
  readonly facts: ((parent: unknown, action: unknown, now: Timestamp) => unknown) | undefined;
  readonly lower: ((output: unknown, port: Port<unknown, unknown>) => void) | undefined;
  readonly events: Map<Message<unknown>, Adapter>;
}

let nextProtocolId = 1;

/**
 * A component's place in a frozen Protocol, resolved from a path. It is
 * valid on every Store of that Protocol, and refused by every other.
 */
export class Mount<C extends AnyComponent> {
  /** @internal */
  readonly index: number;
  /** @internal */
  readonly protocolId: number;
  /** The mount's identity: the xxh3-64 hash of its path. */
  readonly instance: InstanceId;
  /** Its path, such as `/cart`. */
  readonly path: string;
  readonly component: C;

  /** @internal Use `Protocol.resolve`. */
  static make<C extends AnyComponent>(
    index: number,
    protocolId: number,
    instance: InstanceId,
    path: string,
    component: C,
  ): Mount<C> {
    return new Mount(index, protocolId, instance, path, component);
  }

  private constructor(
    index: number,
    protocolId: number,
    instance: InstanceId,
    path: string,
    component: C,
  ) {
    this.index = index;
    this.protocolId = protocolId;
    this.instance = instance;
    this.path = path;
    this.component = component;
  }
}

/**
 * A frozen Protocol: the mounted tree of components, checked and from then
 * on immutable, typed by its root's State and Services. Every Store of an
 * application runs from one Protocol, and mounts are resolved against it.
 */
export class Protocol<S, Svc> {
  /** @internal */
  readonly id: number;
  /** @internal */
  readonly mounts: readonly MountDef[];
  /** Keeps `S` and `Svc` invariant. */
  declare readonly __root: (root: [S, Svc]) => [S, Svc];

  /** @internal Made by `Registry.freeze`. */
  static make<S, Svc>(mounts: readonly MountDef[]): Protocol<S, Svc> {
    return new Protocol(mounts);
  }

  private constructor(mounts: readonly MountDef[]) {
    this.id = nextProtocolId++;
    this.mounts = mounts;
  }

  /**
   * The mount at `path`, as a handle for the Stores of this Protocol. A path
   * that starts at another root component than this Protocol's is refused
   * as `otherComponent` at `/`, as `Registry.admit` is at freeze.
   */
  resolve<C extends AnyComponent>(
    path: Path<C>,
  ):
    | { readonly ok: true; readonly mount: Mount<C> }
    | { readonly ok: false; readonly error: ResolveError } {
    if ((this.mounts[0] as MountDef).component !== path.root) {
      return { ok: false, error: { kind: "otherComponent", path: "/" } };
    }
    let index = 0;
    for (const name of path.names) {
      const def = this.mounts[index] as MountDef;
      const child = def.children.get(name);
      if (child === undefined)
        return { ok: false, error: { kind: "noMount", name, under: def.path } };
      index = child;
    }
    const def = this.mounts[index] as MountDef;
    if (def.component !== path.component) {
      return { ok: false, error: { kind: "otherComponent", path: def.path } };
    }
    return { ok: true, mount: Mount.make(index, this.id, def.instance, def.path, path.component) };
  }

  /** `resolve`, throwing when the path names no mount of its component. */
  resolveOrThrow<C extends AnyComponent>(path: Path<C>): Mount<C> {
    const r = this.resolve(path);
    if (r.ok) return r.mount;
    throw new Error(
      r.error.kind === "noMount"
        ? `causet: no mount ${r.error.name} under ${r.error.under}`
        : `causet: ${r.error.path} holds another component type`,
    );
  }

  /** The mount's path, such as `/cart`. */
  pathOf(mount: Mount<AnyComponent>): string {
    return (this.mounts[mount.index] as MountDef).path;
  }

  /** The mount's identity: the xxh3-64 hash of its path, as in every port. */
  instanceOf(mount: Mount<AnyComponent>): InstanceId {
    return mount.instance;
  }
}

// ---------------------------------------------------------------------------
// Registration

interface Builder {
  readonly mounts: MountDef[];
  readonly problems: Problem[];
}

function newMount(
  component: AnyComponent,
  path: string,
  parent: number,
  lens: ErasedLens | undefined,
  service: ((service: unknown) => unknown) | undefined,
  guard: MountDef["guard"],
  facts: MountDef["facts"],
  lower: MountDef["lower"],
): MountDef {
  return {
    path,
    instance: xxh3(path),
    parent,
    chain: [],
    component,
    hasEffects: !isNever(component.effects),
    children: new Map(),
    lens,
    service,
    guard,
    rootGuard: undefined,
    facts,
    lower,
    events: new Map(),
  };
}

// Runs `component`'s `register` for the mount at `index`. Its registrar is
// live only while `register` runs: a call kept for later, such as one an
// async `register` makes after an `await`, throws rather than change a tree
// that may be frozen and in use. An async `register` is a problem freeze
// reports; its promise is observed, so that the throw it then ends with is
// no unhandled rejection.
function runRegister(b: Builder, index: number, component: AnyComponent): void {
  if (component.register === undefined) return;
  const registrar = new RegistrarImpl(b, index, component);
  let result: unknown;
  try {
    result = component.register(registrar);
  } finally {
    registrar.live = false;
  }
  if (isThenable(result)) {
    ignoreRejection(result);
    b.problems.push({ kind: "asyncRegister", path: (b.mounts[index] as MountDef).path });
  }
}

class RegistrarImpl implements Registrar<unknown, unknown, unknown, unknown, unknown> {
  readonly #builder: Builder;
  readonly #mount: number;
  readonly #component: AnyComponent;
  /** Whether its `register` is still running. */
  live = true;

  constructor(builder: Builder, mount: number, component: AnyComponent) {
    this.#builder = builder;
    this.#mount = mount;
    this.#component = component;
  }

  #checkLive(): void {
    if (!this.live) {
      const path = (this.#builder.mounts[this.#mount] as MountDef).path;
      throw new Error(`causet: ${path}'s registrar used after its register returned`);
    }
  }

  child<C extends AnyComponent>(
    slot: Child<unknown, C>,
    binding: ChildBinding<unknown, unknown, unknown, C>,
  ): void {
    this.#checkLive();
    const b = this.#builder;
    const parent = b.mounts[this.#mount] as MountDef;
    const path = parent.path === "/" ? `/${slot.name}` : `${parent.path}/${slot.name}`;
    if (parent.children.has(slot.name)) {
      b.problems.push({ kind: "slotBoundTwice", path });
      return;
    }
    const child = slot.component;
    if (binding.onOutput === undefined && !isNever(child.outputs)) {
      b.problems.push({ kind: "noLowerer", path });
    }
    const onOutput = binding.onOutput;
    const lower =
      onOutput === undefined
        ? undefined
        : (output: unknown, port: Port<unknown, unknown>) => onOutput(output, port, slot);
    const guard = binding.guard as MountDef["guard"];
    const index = b.mounts.length;
    b.mounts.push(
      newMount(
        child,
        path,
        this.#mount,
        eraseLens(binding.lens as Lens<unknown, unknown> | OptionalLens<unknown, unknown>),
        binding.service as ((service: unknown) => unknown) | undefined,
        guard,
        binding.facts as MountDef["facts"],
        lower,
      ),
    );
    parent.children.set(slot.name, index);
    runRegister(b, index, child);
  }

  event<Ev>(message: Message<Ev>, adapt: (event: Ev, port: Port<unknown, unknown>) => void): void {
    this.#checkLive();
    const def = this.#builder.mounts[this.#mount] as MountDef;
    const m = message as Message<unknown>;
    if (def.events.has(m)) {
      this.#builder.problems.push({
        kind: "eventRegisteredTwice",
        path: def.path,
        event: message.name,
      });
      return;
    }
    def.events.set(m, adapt as Adapter);
  }
}

/** The result of a freeze: the Protocol, or every problem found. */
export type FreezeResult<S, Svc> =
  | { readonly ok: true; readonly protocol: Protocol<S, Svc> }
  | { readonly ok: false; readonly problems: readonly Problem[] };

/**
 * The tree being built, typed by the root's State and Services. Its `root`
 * mounts the root component at `/`, which registers the whole tree; `freeze`
 * checks it and makes a Protocol of it.
 */
export class Registry<S, Svc> {
  readonly #builder: Builder = { mounts: [], problems: [] };
  #hasRoot = false;
  /** `admit` calls, resolved by `freeze`. */
  readonly #rootGuards: PendingRootGuard[] = [];

  /** The root component, whose State and Service are the whole Store's. */
  root<A, E, O>(component: Component<S, Svc, A, E, O>): void {
    const b = this.#builder;
    if (b.mounts.length > 0) {
      b.problems.push({ kind: "rootRegisteredTwice" });
      return;
    }
    if (!isNever(component.outputs as Message<unknown>))
      b.problems.push({ kind: "rootHasOutputs" });
    this.#hasRoot = true;
    const c = component as AnyComponent;
    b.mounts.push(newMount(c, "/", -1, undefined, undefined, undefined, undefined, undefined));
    runRegister(b, 0, c);
  }

  /**
   * Sets a root guard on the mount at `path`, anywhere below the root: a
   * check of the whole State, the mount's own State, its Action and the
   * time, as pure as a component's `isEnabled`. It returns its answer
   * synchronously: one that returns a promise throws, as every admission
   * check does.
   *
   * It checks every Action that enters the mount, that is, that the Store
   * admits there to start an execution: a root input, a queued Action, an
   * Action adapted from an Event or lowered from an Output, a dispatch from
   * an Effect handler, a `dispatchTo`. It also checks an inline call
   * (`reduceChild`) the root makes, the one caller that holds the whole
   * State. An inline call made below the root runs inside its caller's
   * execution without it: the caller takes that on, and observers are told
   * (`InlineCall.rootGuardSkipped`). So an Action forwarded inline below the
   * root is checked where it entered, by that mount's root guard.
   *
   * The checks run in this order: the mount's State is there, its root
   * guard, its parent's slot guard, its own `isEnabled`. An exception thrown
   * in the guard faults the Store, as one anywhere in a root input does; on
   * the root's inline call it propagates through `reduceChild` to the
   * caller first, like any exception in an inline call's checks or in the
   * child's reducer, and faults the Store if uncaught. `freeze` reports a
   * path that names no mount or another component, a root guard on the root
   * itself, and a second root guard on a mount.
   */
  admit<C extends AnyComponent>(
    path: Path<C>,
    guard: (root: S, state: StateOf<C>, action: ActionOf<C>, now: Timestamp) => boolean,
  ): void {
    this.#rootGuards.push({
      root: path.root,
      names: path.names,
      component: path.component,
      guard: guard as RootGuard,
    });
  }

  /** Mounts the tree and checks it, reporting every problem it finds, not only the first. */
  freeze(): FreezeResult<S, Svc> {
    const b = this.#builder;
    const mounts = b.mounts;
    const problems = [...b.problems];
    if (mounts.length === 0) problems.push({ kind: "noRoot" });
    for (let i = 0; i < mounts.length; i++) {
      const a = mounts[i] as MountDef;
      for (let j = i + 1; j < mounts.length; j++) {
        const other = mounts[j] as MountDef;
        if (a.instance === other.instance) {
          problems.push({ kind: "instanceCollision", first: a.path, second: other.path });
        }
      }
    }
    // The root guards, by mount, resolved in the order they were set.
    const rootGuards = new Map<number, RootGuard>();
    if (mounts.length !== 0) {
      for (const pending of this.#rootGuards) {
        const problem = placeRootGuard(mounts, pending, rootGuards);
        if (problem !== undefined) problems.push(problem);
      }
    }
    for (const def of mounts) {
      const bound = def.facts !== undefined;
      if (def.component.readsFacts && !bound) problems.push({ kind: "noFacts", path: def.path });
      if (!def.component.readsFacts && bound)
        problems.push({ kind: "undeclaredFacts", path: def.path });
    }
    for (let i = 0; i < mounts.length; i++) {
      const def = mounts[i] as MountDef;
      if (!def.hasEffects) continue;
      // Every mount between it and the root must project the Service on.
      for (let current = i; (mounts[current] as MountDef).parent !== -1; ) {
        const at = mounts[current] as MountDef;
        if (at.service === undefined) {
          problems.push({ kind: "noServiceProjection", path: def.path, at: at.path });
          break;
        }
        current = at.parent;
      }
    }
    if (problems.length !== 0 || !this.#hasRoot) {
      return { ok: false, problems: problems.length === 0 ? [{ kind: "noRoot" }] : problems };
    }
    for (let i = 0; i < mounts.length; i++) {
      const chain: number[] = [];
      for (let current = i; current > 0; current = (mounts[current] as MountDef).parent) {
        chain.unshift(current);
      }
      (mounts[i] as MountDef).chain = chain;
    }
    // A guarded mount is a copy that holds its guard: the Registry's own
    // mounts stay unguarded, so an `admit` after an earlier freeze changes
    // nothing in the Protocol that freeze made.
    const frozen =
      rootGuards.size === 0
        ? mounts
        : mounts.map((def, i) => {
            const rootGuard = rootGuards.get(i);
            return rootGuard === undefined ? def : { ...def, rootGuard };
          });
    return { ok: true, protocol: Protocol.make<S, Svc>(frozen) };
  }

  /** `freeze`, throwing with every problem in words. */
  freezeOrThrow(): Protocol<S, Svc> {
    const r = this.freeze();
    if (r.ok) return r.protocol;
    throw new Error(`causet: ${r.problems.map(problemMessage).join("; ")}`);
  }
}

// A root guard as `admit` keeps it until `freeze` resolves its path.
interface PendingRootGuard {
  readonly root: AnyComponent;
  readonly names: readonly string[];
  readonly component: AnyComponent;
  readonly guard: RootGuard;
}

// Resolves a root guard's path and sets the guard on its mount in `placed`;
// the problem with it otherwise.
function placeRootGuard(
  mounts: readonly MountDef[],
  pending: PendingRootGuard,
  placed: Map<number, RootGuard>,
): Problem | undefined {
  const path = `/${pending.names.join("/")}`;
  if ((mounts[0] as MountDef).component !== pending.root) {
    return { kind: "rootGuardOtherComponent", path: "/" };
  }
  let index = 0;
  for (const name of pending.names) {
    const child = (mounts[index] as MountDef).children.get(name);
    if (child === undefined) return { kind: "rootGuardNoMount", path };
    index = child;
  }
  if ((mounts[index] as MountDef).component !== pending.component) {
    return { kind: "rootGuardOtherComponent", path };
  }
  if (pending.names.length === 0) return { kind: "rootGuardOnRoot" };
  if (placed.has(index)) return { kind: "rootGuardTwice", path };
  placed.set(index, pending.guard);
  return undefined;
}

// ---------------------------------------------------------------------------
// The Event bus's constructors

let nextSession = 1;

/** The sending side and the inbox of a new bus. */
export interface Bus {
  /** The sending side, which Services and other code keep. */
  readonly sink: Sink;
  /** The receiving side, which one Store takes. */
  readonly inbox: Inbox;
}

/** What a bus is made with. */
export interface BusOptions {
  /** How many Events the worker lane holds, its head included. */
  readonly workerCapacity: number;
  /**
   * The session of the Store that takes it: two runs that give their Stores
   * the same sessions make the same request IDs. A fresh one by default,
   * above 2^52 so it meets no session chosen by hand.
   */
  readonly session?: SessionId;
}

/** A bus for one Store of `protocol`. */
export function eventBus<S, Svc>(protocol: Protocol<S, Svc>, options: BusOptions): Bus {
  const session = options.session ?? 2 ** 52 + nextSession++;
  const lanes = new Lanes(options.workerCapacity, false);
  const sink = Sink.make(lanes, protocol, session);
  return { sink, inbox: Inbox.make(sink) };
}

/**
 * A held bus, for tests and simulations: every accepted send waits until the
 * returned control releases it into its lane, or discards it.
 */
export function heldBus<S, Svc>(
  protocol: Protocol<S, Svc>,
  options: { readonly workerCapacity: number; readonly session: SessionId },
): Bus & { readonly held: Held } {
  const lanes = new Lanes(options.workerCapacity, true);
  const sink = Sink.make(lanes, protocol, options.session);
  return { sink, inbox: Inbox.make(sink), held: Held.make(lanes, protocol) };
}

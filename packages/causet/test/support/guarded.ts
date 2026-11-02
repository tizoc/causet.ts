// The tree the root-guard tests and the cross-port conformance trace share,
// the Rust port's `tests/guarded/mod.rs`: / -> mid -> leaf -> tip, a second
// mount of Mid at /other and a third, absent unless set, at /spare. /mid
// has a root guard, `midMayForward`, the leaf under it another, `mayAdd`,
// the one under /other a third, `otherMayAdd`, and /spare a fourth,
// `spareNever`.

import {
  bugCondition,
  child,
  component,
  field,
  message,
  type Outcome,
  optionalLens,
  type Path,
  rootPath,
} from "../../src/index.ts";

// ---------------------------------------------------------------------------
// Tip: reports what it is asked, as an Output its parent lowers.

export type TipAction = { readonly kind: "tip.report"; readonly n: number };
export type TipOutput = { readonly kind: "tip.reported"; readonly n: number };

export const tip = component<undefined>()({
  name: "tip",
  actions: message<TipAction>("tip.action"),
  outputs: message<TipOutput>("tip.output"),
  reduce(ctx, action) {
    ctx.emitOutput({ kind: "tip.reported", n: action.n });
  },
});

// ---------------------------------------------------------------------------
// Leaf: adds numbers, and reaches `leaf.add` by every route that enters a
// mount. Its own check refuses 100 and more.

export interface LeafState {
  readonly total: number;
  readonly tip: undefined;
}

export const emptyLeaf: LeafState = { total: 0, tip: undefined };

export type LeafAction =
  | { readonly kind: "leaf.add"; readonly n: number }
  /** Queues `leaf.add` for itself. */
  | { readonly kind: "leaf.again"; readonly n: number }
  /** `leaf.add` from its Effect handler. */
  | { readonly kind: "leaf.echo"; readonly n: number }
  /** `leaf.add` lowered from its child's Output. */
  | { readonly kind: "leaf.ask"; readonly n: number };

export type LeafEffect = { readonly kind: "leaf.echo"; readonly n: number };

export type Bumped = { readonly kind: "leaf.bumped"; readonly n: number };
export const bumped = message<Bumped>("leaf.bumped");

export const tipSlot = child<LeafState>()("tip", tip);

export const leaf = component<LeafState>()({
  name: "leaf",
  actions: message<LeafAction>("leaf.action"),
  effects: message<LeafEffect>("leaf.effect"),
  isEnabled: (_, action) => !(action.kind === "leaf.add" && action.n >= 100),
  reduce(ctx, action) {
    switch (action.kind) {
      case "leaf.add":
        ctx.update((s) => ({ ...s, total: s.total + action.n }));
        break;
      case "leaf.again":
        ctx.emitAction({ kind: "leaf.add", n: action.n });
        break;
      case "leaf.echo":
        ctx.emitEffect({ kind: "leaf.echo", n: action.n });
        break;
      case "leaf.ask":
        ctx.toChild(tipSlot, { kind: "tip.report", n: action.n });
        break;
    }
  },
  handle(ctx, effect) {
    ctx.dispatch({ kind: "leaf.add", n: effect.n });
  },
  register(r) {
    r.child(tipSlot, {
      lens: field("tip"),
      onOutput: (output, port) => port.emitAction({ kind: "leaf.add", n: output.n }),
    });
    r.event(bumped, (event, port) => port.emitAction({ kind: "leaf.add", n: event.n }));
  },
});

// ---------------------------------------------------------------------------
// Mid: forwards to its leaf inline or queued, and can drop it. Its slot guard
// refuses an addition ending in 13, and its own check forwarding one of 1000
// or more.

export interface MidState {
  readonly leaf: LeafState | undefined;
  readonly outcomes: readonly Outcome[];
}

export const emptyMid: MidState = { leaf: emptyLeaf, outcomes: [] };

export interface MidServices {
  readonly leaf: undefined;
}

export type MidAction =
  | { readonly kind: "mid.forward"; readonly action: LeafAction }
  | { readonly kind: "mid.send"; readonly action: LeafAction }
  | { readonly kind: "mid.drop_leaf" };

export const leafSlot = child<MidState>()("leaf", leaf);

export const mid = component<MidState, MidServices>()({
  name: "mid",
  actions: message<MidAction>("mid.action"),
  isEnabled: (_, action) =>
    !(
      action.kind === "mid.forward" &&
      action.action.kind === "leaf.add" &&
      action.action.n >= 1000
    ),
  reduce(ctx, action) {
    switch (action.kind) {
      case "mid.forward": {
        const outcome = ctx.reduceChild(leafSlot, action.action);
        ctx.update((s) => ({ ...s, outcomes: [...s.outcomes, outcome] }));
        break;
      }
      case "mid.send":
        ctx.toChild(leafSlot, action.action);
        break;
      case "mid.drop_leaf":
        ctx.update((s) => ({ ...s, leaf: undefined }));
        break;
    }
  },
  register(r) {
    r.child(leafSlot, {
      lens: optionalLens(
        (s) => s.leaf,
        (s, leaf) => ({ ...s, leaf }),
      ),
      service: (s) => s.leaf,
      guard: (_, action) => !(action.kind === "leaf.add" && action.n % 100 === 13),
    });
  },
});

// ---------------------------------------------------------------------------
// App: three mounts of Mid, and inline calls into /mid and /spare. The leaf
// under /mid is gated by `blocked` and a limit on its total, the one under
// /other by `otherBlocked`. The root guard on /mid checks an addition
// forwarded through it (the forwarding rule), and App's slot guard on /mid
// refuses one ending in 31; /other has neither. /spare is absent unless set,
// and its root guard refuses everything. Mid refuses forwarding 1000 or
// more.

export interface AppState {
  readonly blocked: readonly number[];
  readonly otherBlocked: readonly number[];
  readonly limit: number;
  readonly mid: MidState;
  readonly other: MidState;
  readonly spare: MidState | undefined;
}

export const emptyApp: AppState = {
  blocked: [],
  otherBlocked: [],
  limit: 0,
  mid: emptyMid,
  other: emptyMid,
  spare: undefined,
};

export interface AppServices {
  readonly mid: MidServices;
  readonly other: MidServices;
  readonly spare: MidServices;
}

export const appServices: AppServices = {
  mid: { leaf: undefined },
  other: { leaf: undefined },
  spare: { leaf: undefined },
};

export type AppAction =
  | { readonly kind: "app.block"; readonly n: number }
  | { readonly kind: "app.unblock"; readonly n: number }
  /** Calls /mid inline. */
  | { readonly kind: "app.mid"; readonly action: MidAction }
  /** Calls /spare inline. */
  | { readonly kind: "app.spare"; readonly action: MidAction }
  /**
   * Blocks `n`, then forwards an addition of it through /mid inline: the
   * root guard on /mid sees the block.
   */
  | { readonly kind: "app.block_then_forward"; readonly n: number };

export const midSlot = child<AppState>()("mid", mid);
export const otherSlot = child<AppState>()("other", mid);
export const spareSlot = child<AppState>()("spare", mid);

export const app = component<AppState, AppServices>()({
  name: "app",
  actions: message<AppAction>("app.action"),
  reduce(ctx, action) {
    switch (action.kind) {
      case "app.block":
        ctx.update((s) => ({ ...s, blocked: [...s.blocked, action.n] }));
        break;
      case "app.unblock":
        ctx.update((s) => ({ ...s, blocked: s.blocked.filter((b) => b !== action.n) }));
        break;
      case "app.mid":
        ctx.reduceChild(midSlot, action.action);
        break;
      case "app.spare":
        ctx.reduceChild(spareSlot, action.action);
        break;
      case "app.block_then_forward":
        ctx.update((s) => ({ ...s, blocked: [...s.blocked, action.n] }));
        ctx.reduceChild(midSlot, {
          kind: "mid.forward",
          action: { kind: "leaf.add", n: action.n },
        });
        break;
    }
  },
  register(r) {
    r.child(midSlot, {
      lens: field("mid"),
      service: (s) => s.mid,
      guard: (_, action) =>
        !(
          action.kind === "mid.forward" &&
          action.action.kind === "leaf.add" &&
          action.action.n % 100 === 31
        ),
    });
    r.child(otherSlot, { lens: field("other"), service: (s) => s.other });
    r.child(spareSlot, {
      lens: optionalLens(
        (s) => s.spare,
        (s, spare) => ({ ...s, spare }),
      ),
      service: (s) => s.spare,
    });
  },
});

/** The root guard on /mid: an addition forwarded to the leaf, checked where it entered. */
export function midMayForward(app: AppState, _mid: MidState, action: MidAction): boolean {
  return !(
    action.kind === "mid.forward" &&
    action.action.kind === "leaf.add" &&
    app.blocked.includes(action.action.n)
  );
}

/**
 * The root guard on /spare: it refuses everything, so a refusal as absent
 * shows that availability is checked first.
 */
export function spareNever(_app: AppState, _spare: MidState, _action: MidAction): boolean {
  return false;
}

/** The root guard on /mid/leaf. It reads the whole State and the leaf's. */
export function mayAdd(app: AppState, leaf: LeafState, action: LeafAction): boolean {
  if (action.kind !== "leaf.add") return true;
  if (action.n === 666) throw new Error("a root guard that panics");
  if (action.n === 777) {
    bugCondition("a root guard's report");
    return false;
  }
  return !app.blocked.includes(action.n) && leaf.total + action.n <= app.limit;
}

export function otherMayAdd(app: AppState, _leaf: LeafState, action: LeafAction): boolean {
  return !(action.kind === "leaf.add" && app.otherBlocked.includes(action.n));
}

export function midPath(): Path<typeof mid> {
  return rootPath(app).child(midSlot);
}

export function sparePath(): Path<typeof mid> {
  return rootPath(app).child(spareSlot);
}

export function midLeaf(): Path<typeof leaf> {
  return rootPath(app).child(midSlot).child(leafSlot);
}

export function otherLeaf(): Path<typeof leaf> {
  return rootPath(app).child(otherSlot).child(leafSlot);
}

// The tree of the Rust port's conformance_facts example: a worker with a
// part of its own, and its siblings. Every component below the root is told
// facts, and says so in `lines`, between the observers' lines, so the trace
// says when the facts were computed, not only what they were.

import assert from "node:assert/strict";
import {
  child,
  component,
  field,
  type Meta,
  message,
  optionalLens,
  type Timestamp,
} from "../../src/index.ts";

/** The trace so far. */
export const lines: string[] = [];

/** A number its parent keeps, what the Action asked, and the time the slot was given. */
export interface Told {
  readonly parent: number;
  readonly asked: number;
  readonly at: Timestamp;
}

/** What a slot computes, and says it did. */
function told(slot: string, parent: number, asked: number, at: Timestamp): Told {
  lines.push(`compute ${slot} asked ${asked}`);
  return { parent, asked, at };
}

/** What a reducer read. */
function reduced(component: string, asked: number, facts: Told, meta: Meta): void {
  assert.deepEqual([facts.asked, facts.at], [asked, meta.time]);
  lines.push(`reduce ${component} asked ${asked} told ${facts.parent}`);
}

// ---------------------------------------------------------------------------
// Keeper: keeps numbers. The worker's child, and the worker's siblings.

export type Keep = { readonly kind: "keeper.keep"; readonly n: number };
export type Kept = { readonly kind: "keeper.kept"; readonly n: number };

export const keep = (n: number): Keep => ({ kind: "keeper.keep", n });

const keeper = component<readonly number[], undefined, Told>()({
  name: "keeper",
  actions: message<Keep>("keeper.action"),
  outputs: message<Kept>("keeper.output"),
  readsFacts: true,
  reduce(ctx, { n }, meta) {
    reduced("keeper", n, ctx.facts, meta);
    ctx.update((kept) => [...kept, n]);
    ctx.emitOutput({ kind: "keeper.kept", n });
  },
});

// ---------------------------------------------------------------------------
// Worker: emits on every route, and holds a keeper of its own.

export interface WorkerState {
  readonly taken: readonly number[];
  readonly part: readonly number[];
}

export type WorkerAction =
  /** Refused for 13. */
  | { readonly kind: "worker.take"; readonly n: number }
  /** Queues a take before and after its Output, then an Effect. */
  | { readonly kind: "worker.spread"; readonly n: number }
  /** Takes, then calls its part inline. */
  | { readonly kind: "worker.call_part"; readonly n: number };
type Ask = { readonly kind: "worker.ask"; readonly n: number };
type Done = { readonly kind: "worker.done"; readonly n: number };

export type Answered = { readonly kind: "worker.answered"; readonly n: number };
export const answered = message<Answered>("worker.event");

export const take = (n: number): WorkerAction => ({ kind: "worker.take", n });

const partSlot = child<WorkerState>()("part", keeper);

const worker = component<WorkerState, undefined, Told>()({
  name: "worker",
  actions: message<WorkerAction>("worker.action"),
  effects: message<Ask>("worker.effect"),
  outputs: message<Done>("worker.output"),
  readsFacts: true,
  isEnabled: (_, { kind, n }) => !(kind === "worker.take" && n === 13),
  reduce(ctx, { kind, n }, meta) {
    reduced("worker", n, ctx.facts, meta);
    if (kind === "worker.spread") {
      ctx.emitAction(take(n + 1));
      ctx.emitOutput({ kind: "worker.done", n });
      ctx.emitAction(take(n + 2));
      ctx.emitEffect({ kind: "worker.ask", n: n + 3 });
      return;
    }
    ctx.update((s) => ({ ...s, taken: [...s.taken, n] }));
    if (kind === "worker.call_part") ctx.reduceChild(partSlot, keep(n + 1));
  },
  handle(ctx, { n }) {
    ctx.dispatch(take(n));
    assert.ok(ctx.reply(answered).trySend({ kind: "worker.answered", n: n + 1 }).ok);
  },
  register(r) {
    r.child(partSlot, {
      lens: field("part"),
      facts: (s, { n }, now) => told("part", s.taken.length, n, now),
      onOutput: ({ n }, port) => port.emitAction(take(n)),
    });
    r.event(answered, ({ n }, port) => {
      port.toChild(partSlot, keep(n));
      port.emitAction(take(n + 1));
      port.toChild(partSlot, keep(n + 2));
    });
  },
});

// ---------------------------------------------------------------------------
// App: the root.

export interface AppState {
  readonly limit: number;
  readonly worker: WorkerState;
  readonly history: readonly number[];
  /** Never created. */
  readonly spare?: readonly number[];
}

export const emptyApp: AppState = { limit: 0, worker: { taken: [], part: [] }, history: [] };

export type AppAction =
  | { readonly kind: "app.raise" }
  /** Queues for its children, with the limit raised in between. */
  | { readonly kind: "app.send"; readonly n: number }
  /** Calls the worker inline, the limit raised before each call. */
  | { readonly kind: "app.call"; readonly n: number };

export const workerSlot = child<AppState>()("worker", worker);
export const historySlot = child<AppState>()("history", keeper);
export const spareSlot = child<AppState>()("spare", keeper);

export const app = component<AppState>()({
  name: "app",
  actions: message<AppAction>("app.action"),
  reduce(ctx, action) {
    const raise = () => ctx.update((s) => ({ ...s, limit: s.limit + 1 }));
    switch (action.kind) {
      case "app.raise":
        raise();
        break;
      case "app.send":
        ctx.toChild(workerSlot, take(action.n));
        ctx.emitAction({ kind: "app.raise" });
        ctx.toChild(workerSlot, take(action.n + 1));
        ctx.toChild(workerSlot, take(13));
        ctx.toChild(historySlot, keep(14));
        ctx.toChild(historySlot, keep(15));
        ctx.toChild(spareSlot, keep(action.n + 2));
        break;
      case "app.call":
        raise();
        ctx.reduceChild(workerSlot, { kind: "worker.spread", n: action.n });
        raise();
        ctx.reduceChild(workerSlot, { kind: "worker.call_part", n: action.n + 10 });
        ctx.reduceChild(workerSlot, take(13));
    }
  },
  register(r) {
    r.child(workerSlot, {
      lens: field("worker"),
      service: (s) => s,
      facts: (s, { n }, now) => told("worker", s.limit, n, now),
      // To the worker's sibling, before and after the limit is raised.
      onOutput({ n }, port) {
        port.toChild(historySlot, keep(n));
        port.emitAction({ kind: "app.raise" });
        port.toChild(historySlot, keep(n + 1));
        port.toChild(historySlot, keep(14));
      },
    });
    r.child(historySlot, {
      lens: field("history"),
      guard: (_, { n }) => n !== 14,
      facts: (s, { n }, now) => told("history", s.limit, n, now),
      onOutput() {},
    });
    r.child(spareSlot, {
      lens: optionalLens(
        (s) => s.spare,
        (s, spare) => ({ ...s, spare }),
      ),
      facts: (s, { n }, now) => told("spare", s.limit, n, now),
      onOutput() {},
    });
  },
});

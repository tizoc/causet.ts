// Alarms on the timer Service: the component the Rust port's tests/timer.rs
// and tests/review_timer_edges.rs each define (the two are the same
// machine). A `set` arms a timer pinned to a new request; its `TimerFired`
// Event moves the tag from pending to fired.

import assert from "node:assert/strict";
import {
  component,
  type Mount,
  message,
  Registry,
  type RequestId,
  rootPath,
  type Store,
  type Timer,
  timerFired,
} from "../../src/index.ts";

export interface AlarmState {
  readonly tags: ReadonlyArray<readonly [RequestId, string]>;
  readonly fired: readonly string[];
}

type AlarmAction =
  | { readonly kind: "alarms.set"; readonly tag: string; readonly afterMs: number }
  | { readonly kind: "alarms.fired"; readonly request: RequestId };

type AlarmEffect = {
  readonly kind: "alarms.arm";
  readonly request: RequestId;
  readonly afterMs: number;
};

export const ms = 1_000_000;

export const alarms = component<AlarmState, Timer>()({
  name: "alarms",
  actions: message<AlarmAction>("alarms.action"),
  effects: message<AlarmEffect>("alarms.effect"),
  reduce(ctx, action) {
    if (action.kind === "alarms.set") {
      const request = ctx.newRequest();
      ctx.update((s) => ({ ...s, tags: [...s.tags, [request, action.tag] as const] }));
      ctx.emitEffect({ kind: "alarms.arm", request, afterMs: action.afterMs });
      return;
    }
    const s = ctx.state;
    const found = s.tags.find(([r]) => r.equals(action.request));
    if (found === undefined) throw new Error("an armed alarm");
    ctx.set({
      tags: s.tags.filter(([r]) => !r.equals(action.request)),
      fired: [...s.fired, found[1]],
    });
  },
  handle(ctx, effect) {
    ctx.service.after(effect.afterMs * ms, ctx.reply(timerFired), effect.request);
  },
  register(r) {
    r.event(timerFired, (fired, port) =>
      port.emitAction({ kind: "alarms.fired", request: fired.request }),
    );
  },
});

export const empty: AlarmState = { tags: [], fired: [] };

export function protocol() {
  const registry = new Registry<AlarmState, Timer>();
  registry.root(alarms);
  return registry.freezeOrThrow();
}

export type AlarmMount = Mount<typeof alarms>;

export function mount(p: ReturnType<typeof protocol>): AlarmMount {
  return p.resolveOrThrow(rootPath(alarms));
}

export function set(
  store: Store<AlarmState, Timer>,
  m: AlarmMount,
  tag: string,
  afterMs: number,
): void {
  assert.deepEqual(store.dispatchTo(m, { kind: "alarms.set", tag, afterMs }), {
    ok: true,
    outcome: "executed",
  });
}

export function drain(store: Store<AlarmState, Timer>, n: number): number {
  const r = store.drainEvents(n);
  assert.ok(r.ok, "no fault");
  return r.delivered;
}

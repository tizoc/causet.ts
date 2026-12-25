// The component test harness: one component's reducer run alone, on a
// State given to it, with what it emitted returned.

import { enterBugScope, intoReport, leaveBugScope, takeBugs } from "./bug.ts";
import type {
  ActionOf,
  AnyComponent,
  EffectOf,
  Emission,
  FactsOf,
  OutputOf,
  StateOf,
} from "./component.ts";
import { checkSynchronous } from "./errors.ts";
import type { SessionId, Timestamp } from "./ids.ts";
import { type Collected, noFacts, ReducerCtx } from "./kernel.ts";
import type { Meta } from "./meta.ts";
import type { BugReport } from "./observe.ts";

/** One reduction's result under a `Harness`: the new State and what it emitted, in order. */
export interface Reduction<S, A, E, O> {
  readonly state: S;
  readonly emissions: readonly Emission<A, E, O>[];
}

/**
 * A component's reducer run alone, on a State given to it, with its
 * emissions returned: no Protocol, Store, children or Services. Child calls
 * are recorded rather than run. Executions are numbered and stamped as a
 * Store does it: IDs from 1, times `max(previous, now)`.
 */
export class Harness {
  readonly #session: SessionId;
  #last: Timestamp = 0;
  #nextId = 1;
  #now: Timestamp = 0;
  /** What the next reducer is told, and whose reducer that is. */
  #facts: { readonly component: unknown; readonly value: unknown } | undefined;
  readonly #reports: BugReport[] = [];

  constructor(options: { readonly session?: SessionId } = {}) {
    this.#session = options.session ?? 0;
  }

  /** Sets the time the next reduction runs at. */
  at(now: Timestamp): void {
    this.#now = now;
  }

  /**
   * Supplies the facts of the next reducer to run, `component`'s, as its slot
   * would compute them. Each reducer has its own: supply them again before
   * the next. A refused Action runs no reducer and leaves them. Running
   * another component's reducer while they wait throws.
   */
  facts<C extends AnyComponent>(component: C, facts: FactsOf<C>): void {
    this.#facts = { component, value: facts };
  }

  /** The time the next reduction would run at: `at`'s, or the last one's when the clock stood still or stepped back. */
  nextTime(): Timestamp {
    return Math.max(this.#last, this.#now);
  }

  #keepBugs(): void {
    for (const p of takeBugs()) this.#reports.push(intoReport(p, undefined));
  }

  /** The component's own enabling check, at the time the next execution would have. */
  isEnabled<C extends AnyComponent>(component: C, state: StateOf<C>, action: ActionOf<C>): boolean;
  isEnabled(component: AnyComponent, state: unknown, action: unknown): boolean {
    enterBugScope();
    try {
      const enabled =
        component.isEnabled === undefined || component.isEnabled(state, action, this.nextTime());
      checkSynchronous(enabled, "an enabling check");
      this.#keepBugs();
      return enabled;
    } finally {
      leaveBugScope();
    }
  }

  /** Runs the reducer as one root execution, skipping the enabling check. */
  reduce<C extends AnyComponent>(
    component: C,
    state: StateOf<C>,
    action: ActionOf<C>,
  ): Reduction<StateOf<C>, ActionOf<C>, EffectOf<C>, OutputOf<C>> {
    const facts = this.#facts;
    if (facts !== undefined && facts.component !== component) {
      const { name } = facts.component as AnyComponent;
      throw new Error(
        `causet: the harness's facts are ${name}'s, and the reducer ${component.name}'s`,
      );
    }
    const time = this.nextTime();
    const meta: Meta = { id: this.#nextId++, depth: 1, time, origin: undefined };
    this.#last = time;
    const collected: Collected = { session: this.#session, emissions: [] };
    const told = facts === undefined ? noFacts : facts.value;
    const ctx = new ReducerCtx(undefined, collected, 0, state, told, meta, undefined);
    this.#facts = undefined;
    enterBugScope();
    try {
      checkSynchronous(component.reduce(ctx, action, meta), "a reducer");
      this.#keepBugs();
    } finally {
      leaveBugScope();
      ctx.finish();
    }
    return {
      state: ctx.current as StateOf<C>,
      emissions: collected.emissions as Emission<ActionOf<C>, EffectOf<C>, OutputOf<C>>[],
    };
  }

  /** One root transition as a Store runs it: the enabling check, then the reducer. A refusal leaves State and time alone. */
  dispatch<C extends AnyComponent>(
    component: C,
    state: StateOf<C>,
    action: ActionOf<C>,
  ):
    | ({ readonly ok: true } & Reduction<StateOf<C>, ActionOf<C>, EffectOf<C>, OutputOf<C>>)
    | { readonly ok: false; readonly error: "disabled" } {
    if (!this.isEnabled(component as AnyComponent, state, action))
      return { ok: false, error: "disabled" };
    const r = this.reduce(component, state, action);
    return { ok: true, state: r.state, emissions: r.emissions };
  }

  /** The bug reports its reductions made, with no place. */
  get bugReports(): readonly BugReport[] {
    return this.#reports;
  }
}

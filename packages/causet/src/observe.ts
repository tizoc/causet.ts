// Observers: callbacks at each execution's start, finish and settlement, and
// at refusals, inline calls, faults, lane reports and bug reports. They
// inspect kinds, causality and timing; they have no dispatch and no State
// authority. With none installed, the Store skips every callback.

import type { ExecutionId, InstanceId, Timestamp } from "./ids.ts";
import type { Payload } from "./message.ts";
import { type Category, causalExecutionId, type Meta, type Origin } from "./meta.ts";

/** Where observers are called. */
export type Boundary =
  /** When the execution starts, before its handler runs. */
  | "start"
  /** After the handler; before an Action's or Event's FIFO drains. */
  | "finish"
  /** After everything an Action or Event caused. */
  | "settled"
  /** The lane report at the start of a drain, outside any execution. */
  | "bus"
  /** An Action refused at admission. */
  | "refused"
  /** A child's Action admitted inline, before its reducer runs. */
  | "inline";

/** What was running when a fault happened, or a bug was reported. */
export type Phase =
  /** An enabling check or a guard. */
  | { readonly kind: "admission" }
  /**
   * A slot computing its child's facts (`ComputeFacts`), as the child's
   * execution begins. For an inline call it is part of the parent's reducer,
   * as its guards are: a fault there is the reducer's, and only a bug report
   * names this phase.
   */
  | { readonly kind: "facts" }
  /** A reducer, a child it called inline, or a lowerer. */
  | { readonly kind: "reducer" }
  /** An Effect handler. */
  | { readonly kind: "handler" }
  /** An Event adapter. */
  | { readonly kind: "adapter" }
  /** Reading the clock, before any execution exists. */
  | { readonly kind: "clock" }
  /** An observer callback at this boundary. */
  | { readonly kind: "observer"; readonly boundary: Boundary }
  /** The named invariant found the State invalid. */
  | { readonly kind: "invariant"; readonly name: string }
  /** The named invariant's checker threw. */
  | { readonly kind: "invariantPanic"; readonly name: string };

/** The phases with no data, shared so that naming one allocates nothing. */
export const Phases = Object.freeze({
  admission: Object.freeze({ kind: "admission" }) as Phase,
  facts: Object.freeze({ kind: "facts" }) as Phase,
  reducer: Object.freeze({ kind: "reducer" }) as Phase,
  handler: Object.freeze({ kind: "handler" }) as Phase,
  adapter: Object.freeze({ kind: "adapter" }) as Phase,
  clock: Object.freeze({ kind: "clock" }) as Phase,
});

const observerPhases: ReadonlyMap<Boundary, Phase> = new Map(
  (["start", "finish", "settled", "bus", "refused", "inline"] as const).map((b) => [
    b,
    Object.freeze({ kind: "observer", boundary: b }) as Phase,
  ]),
);

/** The phase of an observer callback at `boundary`. */
export function observerPhase(boundary: Boundary): Phase {
  return observerPhases.get(boundary) as Phase;
}

function capitalized(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A phase in the Rust port's `Debug` form: `Reducer`, `Observer(Start)`, `Invariant("name")`. */
export function phaseDebug(phase: Phase): string {
  switch (phase.kind) {
    case "observer":
      return `Observer(${capitalized(phase.boundary)})`;
    case "invariant":
      return `Invariant(${JSON.stringify(phase.name)})`;
    case "invariantPanic":
      return `InvariantPanic(${JSON.stringify(phase.name)})`;
    default:
      return capitalized(phase.kind);
  }
}

/** One execution, as observers see it. */
export interface Execution {
  readonly category: Category;
  /** The destination mount's path. */
  readonly path: string;
  readonly instance: InstanceId;
  /** The message's type name. */
  readonly message: string;
  readonly kind: string;
  readonly meta: Meta;
  /** For an Event, the Effect it answers. */
  readonly answers: ExecutionId | undefined;
}

/** Where an Action was sent from. */
export type SentFrom =
  /** A root input. */
  | { readonly kind: "root" }
  /** Dispatched by this Effect's handler. */
  | { readonly kind: "effect"; readonly at: ExecutionId }
  /** Queued, with the origin it would have carried. */
  | { readonly kind: "queued"; readonly origin: Origin }
  /** Called inline within this execution. */
  | { readonly kind: "inline"; readonly at: ExecutionId };

/** The execution that sent the Action; `undefined` for a root input. */
export function sentExecution(sent: SentFrom): ExecutionId | undefined {
  switch (sent.kind) {
    case "root":
      return undefined;
    case "queued":
      return sent.origin.causal;
    default:
      return sent.at;
  }
}

/** What refused an Action. */
export type RefusedBy =
  /** The root guard the application set on its mount (`Registry.admit`). */
  | "root-guard"
  /** Its parent's guard on the slot. */
  | "guard"
  /** Its component's own enabling check. */
  | "component"
  /** Its State is absent: the slot's lens reaches nothing. */
  | "absent";

/** An Action refused at admission. It has no execution. */
export interface Refusal {
  readonly path: string;
  readonly instance: InstanceId;
  readonly message: string;
  readonly kind: string;
  readonly sent: SentFrom;
  readonly by: RefusedBy;
  /** The time it was checked at. */
  readonly time: Timestamp;
}

/** A child's Action reduced inline, within its parent's execution. */
export interface InlineCall {
  readonly path: string;
  readonly instance: InstanceId;
  readonly message: string;
  readonly kind: string;
  /** The parent's execution. */
  readonly within: ExecutionId;
  /** The parent's execution time, which the child's reducer reads too. */
  readonly time: Timestamp;
  /**
   * The child's mount has a root guard that this call did not run: an
   * inline call made below the root, whose caller takes on what the guard
   * checks (`Registry.admit`).
   */
  readonly rootGuardSkipped: boolean;
}

/** The facts a slot computed for its child's reducer, which runs next. */
export interface FactsInfo {
  /** The child's mount. */
  readonly path: string;
  readonly instance: InstanceId;
  /** The execution they are for: the child's own, or its parent's when it is called inline. */
  readonly at: ExecutionId;
  readonly facts: unknown;
}

/** What observers learn about a fault. */
export interface FaultInfo {
  readonly phase: Phase;
  /** The innermost execution, if one was allocated. */
  readonly at: ExecutionId | undefined;
  readonly message: string;
}

/** The bus at the start of a drain. */
export interface BusDepths {
  /** Events waiting in the Store lane. */
  readonly storeLane: number;
  /** Events waiting in the worker lane, its head included. */
  readonly workerLane: number;
  /** Sends refused for room since the last report. */
  readonly rejectedFull: number;
}

/** Where in a Store's run a bug was reported. */
export interface BugPlace {
  /** What was running. */
  readonly phase: Phase;
  /**
   * The execution it happened in. For admission, the execution that queued
   * or dispatched the Action; `undefined` for an Action dispatched to the Store.
   */
  readonly at: ExecutionId | undefined;
  /** The mount whose code reported it. */
  readonly component: InstanceId;
  /** That mount's path. */
  readonly path: string;
  /** Its position among all the reports of this Store's run, from 0. */
  readonly sequence: number;
}

/** One bug report. */
export interface BugReport {
  /** What was wrong. */
  readonly message: string;
  /** The fields the caller named, each by its `Debug` form. */
  readonly fields: ReadonlyArray<readonly [string, string]>;
  /** The source file of the report. */
  readonly file: string;
  /** Its line. */
  readonly line: number;
  /** Where in the Store it happened; `undefined` outside any Store. */
  readonly place: BugPlace | undefined;
}

/**
 * An observer. Every callback is optional, and only the ones an observer has
 * when it is added are called: a boundary none of the observers has a
 * callback for costs nothing. Only start, refusal and inline callbacks see
 * the payload. A throw in a callback faults the Store as `observer` at that
 * boundary; one in `fault` or `bug` is ignored.
 */
export interface Observer {
  actionStart?(execution: Execution, payload: Payload): void;
  actionFinish?(execution: Execution): void;
  actionSettled?(execution: Execution): void;
  effectStart?(execution: Execution, payload: Payload): void;
  effectFinish?(execution: Execution): void;
  eventStart?(execution: Execution, payload: Payload): void;
  eventFinish?(execution: Execution): void;
  eventSettled?(execution: Execution): void;
  /** An Action refused at admission, wherever it was sent from. It makes no execution. */
  actionRefused?(refusal: Refusal, payload: Payload): void;
  /** A child's Action admitted inline, just before its reducer runs within its parent's execution. */
  inlineAction?(call: InlineCall, payload: Payload): void;
  /**
   * A component that reads facts was given these: after its `actionStart` or
   * `inlineAction`, before its reducer. A throw here is that boundary's.
   */
  facts?(info: FactsInfo): void;
  fault?(info: FaultInfo): void;
  /** Both lanes' depths at the start of each drain. */
  bus?(depths: BusDepths): void;
  bug?(report: BugReport): void;
}

/** Keeps every bug report, so a test can check them after a run. */
export class BugLog implements Observer {
  readonly #reports: BugReport[] = [];

  /** The reports, in the order they were made. */
  get reports(): readonly BugReport[] {
    return this.#reports;
  }

  /** The reports' messages, in order. */
  get messages(): readonly string[] {
    return this.#reports.map((r) => r.message);
  }

  bug(report: BugReport): void {
    this.#reports.push(report);
  }

  /** Throws if any bug was reported. */
  assertNone(): void {
    if (this.#reports.length !== 0) {
      throw new Error(
        `expected no bug reports, got ${this.#reports.length}: ${this.messages.join("; ")}`,
      );
    }
  }

  /** Throws unless the reports' messages are exactly `messages`, in order. */
  assertMessages(messages: readonly string[]): void {
    const got = this.messages;
    if (got.length !== messages.length || got.some((m, i) => m !== messages[i])) {
      throw new Error(`expected bug reports [${messages.join("; ")}], got [${got.join("; ")}]`);
    }
  }
}

/** One started execution, as `TraceLog` keeps it. */
export interface TraceEntry {
  readonly id: ExecutionId;
  readonly time: Timestamp;
  readonly category: Category;
  readonly path: string;
  readonly kind: string;
  readonly causal: ExecutionId;
  readonly origin: Origin | undefined;
  readonly answers: ExecutionId | undefined;
  readonly depth: number;
}

/** One refused Action, as `TraceLog` keeps it. */
export interface RefusalEntry {
  readonly path: string;
  readonly kind: string;
  readonly sent: SentFrom;
  readonly by: RefusedBy;
  readonly time: Timestamp;
}

/** One child's Action reduced inline, as `TraceLog` keeps it. */
export interface InlineEntry {
  readonly path: string;
  readonly kind: string;
  readonly within: ExecutionId;
  /** The parent's execution time. */
  readonly time: Timestamp;
  /** The child's mount has a root guard that the call did not run. */
  readonly rootGuardSkipped: boolean;
}

/**
 * Keeps every started execution in memory, with the Actions refused and
 * those reduced inline. It grows without bound.
 */
export class TraceLog implements Observer {
  readonly #entries: TraceEntry[] = [];
  readonly #refusals: RefusalEntry[] = [];
  readonly #inline: InlineEntry[] = [];

  /** Every execution started, in the order they started. */
  get entries(): readonly TraceEntry[] {
    return this.#entries;
  }

  /** Every Action refused, in order. */
  get refusals(): readonly RefusalEntry[] {
    return this.#refusals;
  }

  /** Every child's Action reduced inline, in order. */
  get inline(): readonly InlineEntry[] {
    return this.#inline;
  }

  #push(e: Execution): void {
    this.#entries.push({
      id: e.meta.id,
      time: e.meta.time,
      category: e.category,
      path: e.path,
      kind: e.kind,
      causal: causalExecutionId(e.meta),
      origin: e.meta.origin,
      answers: e.answers,
      depth: e.meta.depth,
    });
  }

  actionStart(e: Execution): void {
    this.#push(e);
  }

  effectStart(e: Execution): void {
    this.#push(e);
  }

  eventStart(e: Execution): void {
    this.#push(e);
  }

  actionRefused(r: Refusal): void {
    this.#refusals.push({ path: r.path, kind: r.kind, sent: r.sent, by: r.by, time: r.time });
  }

  inlineAction(i: InlineCall): void {
    this.#inline.push({
      path: i.path,
      kind: i.kind,
      within: i.within,
      time: i.time,
      rootGuardSkipped: i.rootGuardSkipped,
    });
  }
}

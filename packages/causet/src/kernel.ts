// The execution core: how a Store runs its root inputs. Admission (the
// State is there, the application's root guard, the parent's guard, then
// the component's own check), the reducer and Effect contexts, inline and
// queued child calls, Output lowering, per-execution request counters,
// Events run through their adapters, the observer boundaries, bug report
// places and the fault's place. The Store (store.ts) wraps it with the
// root-boundary fault policy.
//
// State is immutable: a reducer reads its State and sets a new one, and a
// child's new State is written back into its parent's through the slot's
// lens. The order "change State, then emit" is checked as the reducer runs:
// a write after the first emission, or any use of a context after its
// handler returned, throws, which faults the Store.
//
// The hot path allocates little: one reducer context and one metadata
// record per execution, and an origin per queued item, built only when it
// runs. Each execution's FIFO is a stretch of one struct-of-arrays stack
// shared by the whole Store, since executions nest strictly: an item's
// consequences run, and are drained, before the next item is read.

import { bugsPending, intoReport, tagBugs, takeBugs } from "./bug.ts";
import { type Envelope, type Lanes, Reply } from "./bus.ts";
import type { Clock } from "./clock.ts";
import type {
  ActionOf,
  AnyComponent,
  Child,
  Ctx,
  DispatchOutcome,
  EffectCtx,
  Emission,
  Outcome,
  Port,
} from "./component.ts";
import {
  checkSynchronous,
  errorMessage,
  ignoreRejection,
  locationOf,
  ObserverPanic,
} from "./errors.ts";
import { type ExecutionId, RequestId, type SessionId, type Timestamp } from "./ids.ts";
import type { Message, Payload } from "./message.ts";
import type { Category, Meta, Origin } from "./meta.ts";
import {
  type Boundary,
  type BugReport,
  type Execution,
  type FactsInfo,
  type FaultInfo,
  type InlineCall,
  type Observer,
  observerPhase,
  type Phase,
  Phases,
  type Refusal,
  type RefusedBy,
  type SentFrom,
} from "./observe.ts";
import { absent, type ErasedLens, type MountDef, type Protocol } from "./protocol.ts";

// ---------------------------------------------------------------------------
// Observers, by callback

/**
 * The observers installed, and for each callback those that have it, read
 * as they are installed. A boundary whose list is empty is skipped whole:
 * no record is made, no observer visited.
 */
export class Listeners {
  readonly all: readonly Observer[];
  readonly actionStart: readonly Observer[];
  readonly actionFinish: readonly Observer[];
  readonly actionSettled: readonly Observer[];
  readonly effectStart: readonly Observer[];
  readonly effectFinish: readonly Observer[];
  readonly eventStart: readonly Observer[];
  readonly eventFinish: readonly Observer[];
  readonly eventSettled: readonly Observer[];
  readonly actionRefused: readonly Observer[];
  readonly inlineAction: readonly Observer[];
  readonly facts: readonly Observer[];
  readonly fault: readonly Observer[];
  readonly bus: readonly Observer[];
  readonly bug: readonly Observer[];

  constructor(all: readonly Observer[]) {
    const having = (callback: keyof Observer): readonly Observer[] =>
      all.filter((o) => typeof o[callback] === "function");
    this.all = all;
    this.actionStart = having("actionStart");
    this.actionFinish = having("actionFinish");
    this.actionSettled = having("actionSettled");
    this.effectStart = having("effectStart");
    this.effectFinish = having("effectFinish");
    this.eventStart = having("eventStart");
    this.eventFinish = having("eventFinish");
    this.eventSettled = having("eventSettled");
    this.actionRefused = having("actionRefused");
    this.inlineAction = having("inlineAction");
    this.facts = having("facts");
    this.fault = having("fault");
    this.bus = having("bus");
    this.bug = having("bug");
  }
}

// ---------------------------------------------------------------------------
// The execution core

const actionItem = 0;
const effectItem = 1;

// A refused admission, by what refused it: apart from every State value.
export class Refused {
  readonly by: RefusedBy;
  constructor(by: RefusedBy) {
    this.by = by;
  }
}
const refusedByRootGuard = new Refused("root-guard");
const refusedByGuard = new Refused("guard");
const refusedByComponent = new Refused("component");
const refusedAsAbsent = new Refused("absent");

// The facts of a component that was given none: apart from every value.
export const noFacts: unique symbol = Symbol("causet.noFacts");

export const fromRoot: SentFrom = Object.freeze({ kind: "root" });

/**
 * What a root input unwinds with once its fault is recorded and a handler
 * that caught the throw has returned: the rest of its work does not run.
 */
export class FaultUnwind extends Error {
  constructor() {
    super("causet: the Store faulted earlier in this root input");
    this.name = "FaultUnwind";
  }
}

/** The part of a Store that runs executions; contexts reach it. */
export class Core {
  readonly proto: Protocol<unknown, unknown>;
  state: unknown;
  readonly services: unknown;
  readonly session: SessionId;
  readonly lanes: Lanes;
  readonly clock: Clock;
  /** The latest execution's time. */
  last: Timestamp;
  /** The next execution's ID: 1 before the first. */
  nextId = 1;
  depth = 0;
  executions = 0;
  bugs = 0;
  listen: Listeners = new Listeners([]);
  /** The time of the root input that ran last, for its settled step. */
  rootTime: Timestamp = 0;
  /**
   * The fault's message, once the Store has faulted. It is recorded where
   * the throw first leaves the work an Effect's dispatch ran, or at the
   * root-input boundary: the first one wins.
   */
  fault: string | undefined = undefined;
  /** Where the error that faulted it was thrown, as `file:line`, when its stack tells. */
  faultLocation: string | undefined = undefined;

  // The executions open and what each is doing, innermost last.
  readonly openAt: (ExecutionId | undefined)[] = [];
  readonly openPhase: Phase[] = [];
  readonly openMount: number[] = [];
  // A phase that runs no application code of a component: the clock, observers.
  special = false;
  specialAt: ExecutionId | undefined = undefined;
  specialPhase: Phase = Phases.clock;
  specialMount = 0;

  // The FIFO stack: every execution's queued items, one stretch each.
  readonly fCategory: number[] = [];
  readonly fTarget: number[] = [];
  readonly fValue: unknown[] = [];
  readonly fCausal: number[] = [];
  readonly fComponent: number[] = [];
  readonly fEmission: number[] = [];
  readonly fLowering: number[] = [];
  fLength = 0;

  constructor(
    proto: Protocol<unknown, unknown>,
    state: unknown,
    services: unknown,
    session: SessionId,
    lanes: Lanes,
    clock: Clock,
    anchor: Timestamp,
  ) {
    this.proto = proto;
    this.state = state;
    this.services = services;
    this.session = session;
    this.lanes = lanes;
    this.clock = clock;
    this.last = anchor;
  }

  mount(index: number): MountDef {
    return this.proto.mounts[index] as MountDef;
  }

  // --- observers, bugs, faults

  setObservers(observers: readonly Observer[]): void {
    this.listen = new Listeners(observers);
  }

  // A throw in a bug or fault callback is ignored, and so is a rejection.
  notifyBug(report: BugReport): void {
    const os = this.listen.bug;
    for (let i = 0; i < os.length; i++) {
      try {
        ignoreRejection((os[i] as Observer).bug?.(report));
      } catch {}
    }
  }

  notifyFault(info: FaultInfo): void {
    const os = this.listen.fault;
    for (let i = 0; i < os.length; i++) {
      try {
        ignoreRejection((os[i] as Observer).fault?.(info));
      } catch {}
    }
  }

  flushBugs(phase: Phase, at: ExecutionId | undefined, mount: number): void {
    if (!bugsPending()) return;
    for (const p of takeBugs()) {
      const sequence = this.bugs++;
      const placePhase = p.tag === undefined ? phase : p.tag.phase;
      const def = this.mount(p.tag === undefined ? mount : p.tag.mount);
      const report = intoReport(p, {
        phase: placePhase,
        at,
        component: def.instance,
        path: def.path,
        sequence,
      });
      this.notifyBug(report);
    }
  }

  setSpecial(at: ExecutionId | undefined, phase: Phase, mount: number): void {
    this.special = true;
    this.specialAt = at;
    this.specialPhase = phase;
    this.specialMount = mount;
  }

  endObservers(at: ExecutionId | undefined, boundary: Boundary, mount: number): void {
    this.special = false;
    this.flushBugs(observerPhase(boundary), at, mount);
  }

  pushOpen(at: ExecutionId | undefined, phase: Phase, mount: number): void {
    this.openAt.push(at);
    this.openPhase.push(phase);
    this.openMount.push(mount);
  }

  popOpen(): void {
    this.openAt.pop();
    this.openPhase.pop();
    this.openMount.pop();
  }

  execution(
    category: Category,
    def: MountDef,
    message: Message<unknown>,
    value: unknown,
    meta: Meta,
    answers: ExecutionId | undefined,
  ): Execution {
    return {
      category,
      path: def.path,
      instance: def.instance,
      message: message.name,
      kind: message.kind(value),
      meta,
      answers,
    };
  }

  // --- State and Service projections

  stateGet(mount: number): unknown {
    const chain = this.mount(mount).chain;
    let current = this.state;
    for (let i = 0; i < chain.length; i++) {
      current = (this.mount(chain[i] as number).lens as ErasedLens).get(current);
      if (current === absent) return absent;
    }
    return current;
  }

  // Writes `value` back down the chain from `i`, through each lens.
  #setFrom(current: unknown, chain: readonly number[], i: number, value: unknown): unknown {
    if (i === chain.length) return value;
    const l = this.mount(chain[i] as number).lens as ErasedLens;
    const child = l.get(current);
    if (child === absent) throw new Error("causet: a State written back is absent");
    return l.set(current, this.#setFrom(child, chain, i + 1, value));
  }

  stateSet(mount: number, value: unknown): void {
    const chain = this.mount(mount).chain;
    this.state = chain.length === 0 ? value : this.#setFrom(this.state, chain, 0, value);
  }

  serviceGet(mount: number): unknown {
    const chain = this.mount(mount).chain;
    let current = this.services;
    for (let i = 0; i < chain.length; i++) {
      const project = this.mount(chain[i] as number).service;
      if (project === undefined) return absent;
      current = project(current);
    }
    return current;
  }

  // --- scheduling

  clockTime(): Timestamp {
    this.setSpecial(undefined, Phases.clock, 0);
    const now = this.clock.now();
    const time = Math.max(now, this.last);
    this.special = false;
    this.flushBugs(Phases.clock, undefined, 0);
    return time;
  }

  nextMeta(origin: Origin | undefined, time: Timestamp | undefined): Meta {
    const t = time === undefined ? this.clockTime() : time;
    this.last = t;
    const id = this.nextId;
    // Exhaustion is a fault, never a wrap-around.
    if (id >= Number.MAX_SAFE_INTEGER) throw new Error("execution IDs exhausted");
    this.nextId = id + 1;
    return { id, depth: this.depth + 1, time: t, origin };
  }

  // Admission at `now`. The checks, in order: the target's State is there,
  // its root guard, its parent's slot guard, its own `isEnabled`. The
  // target's State, read once for its checks and its reducer, or what
  // refused it.
  #admitted(target: number, value: unknown, now: Timestamp): unknown {
    const def = this.mount(target);
    // The parent's State, and the target's through the parent's slot lens,
    // in one walk.
    let parentState: unknown;
    let own: unknown;
    if (def.parent === -1) own = this.state;
    else {
      parentState = this.stateGet(def.parent);
      if (parentState === absent) return refusedAsAbsent;
      own = (def.lens as ErasedLens).get(parentState);
      if (own === absent) return refusedAsAbsent;
    }
    const rootGuard = def.rootGuard;
    if (rootGuard !== undefined) {
      let ok: boolean;
      try {
        ok = rootGuard(this.state, own, value, now);
        checkSynchronous(ok, "a root guard");
      } finally {
        tagBugs(Phases.admission, 0);
      }
      if (!ok) return refusedByRootGuard;
    }
    if (def.guard !== undefined) {
      let ok: boolean;
      try {
        ok = def.guard(parentState, value, now);
        checkSynchronous(ok, "a slot guard");
      } finally {
        tagBugs(Phases.admission, def.parent);
      }
      if (!ok) return refusedByGuard;
    }
    const isEnabled = def.component.isEnabled;
    if (isEnabled !== undefined) {
      const ok = isEnabled(own, value, now);
      checkSynchronous(ok, "an enabling check");
      if (!ok) return refusedByComponent;
    }
    return own;
  }

  admit(
    target: number,
    value: unknown,
    at: ExecutionId | undefined,
    sentAt: ExecutionId | undefined,
    now: Timestamp,
  ): unknown {
    this.pushOpen(at, Phases.admission, target);
    const result = this.#admitted(target, value, now);
    this.popOpen();
    this.flushBugs(Phases.admission, sentAt, target);
    return result;
  }

  refused(target: number, value: unknown, sent: SentFrom, by: RefusedBy, now: Timestamp): void {
    const at = sentAt(sent);
    const os = this.listen.actionRefused;
    if (os.length === 0) return;
    const def = this.mount(target);
    const message = def.component.actions as Message<unknown>;
    this.setSpecial(at, observerPhase("refused"), target);
    // The kind is read only to tell an observer, in its phase.
    const refusal = {
      path: def.path,
      instance: def.instance,
      message: message.name,
      kind: message.kind(value),
      sent,
      by,
      time: now,
    };
    const payload = { message, value };
    for (let i = 0; i < os.length; i++) {
      checkSynchronous((os[i] as Observer).actionRefused?.(refusal, payload), "an observer");
    }
    this.endObservers(at, "refused", target);
  }

  // The facts the slot of `target` computes for the Action starting, at its
  // execution's time, placed at the parent; the observers are told.
  #facts(def: MountDef, target: number, value: unknown, meta: Meta): unknown {
    if (def.facts === undefined) return noFacts;
    this.pushOpen(meta.id, Phases.facts, def.parent);
    const facts = def.facts(this.stateGet(def.parent), value, meta.time);
    checkSynchronous(facts, "a facts function");
    this.popOpen();
    this.flushBugs(Phases.facts, meta.id, def.parent);
    const os = this.listen.facts;
    if (os.length !== 0) {
      this.setSpecial(meta.id, observerPhase("start"), target);
      const info: FactsInfo = { path: def.path, instance: def.instance, at: meta.id, facts };
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).facts?.(info), "an observer");
      }
      this.endObservers(meta.id, "start", target);
    }
    return facts;
  }

  runAction(
    target: number,
    st: unknown,
    value: unknown,
    origin: Origin | undefined,
    time: Timestamp | undefined,
  ): ExecutionId {
    const def = this.mount(target);
    const comp = def.component;
    const meta = this.nextMeta(origin, time);
    this.executions++;
    let observed: Execution | undefined;
    let os = this.listen.actionStart;
    if (os.length !== 0) {
      observed = this.execution("action", def, comp.actions, value, meta, undefined);
      this.setSpecial(meta.id, observerPhase("start"), target);
      const payload = { message: comp.actions as Message<unknown>, value };
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).actionStart?.(observed, payload), "an observer");
      }
      this.endObservers(meta.id, "start", target);
    }
    const facts = this.#facts(def, target, value, meta);
    const start = this.fLength;
    const ctx = new ReducerCtx(this, undefined, target, st, facts, meta, undefined);
    this.pushOpen(meta.id, Phases.reducer, target);
    try {
      checkSynchronous(comp.reduce(ctx, value, meta), "a reducer");
    } finally {
      // The reducer's State reaches the Store's as it returns, or throws.
      ctx.finish();
      if (ctx.current !== st) this.stateSet(target, ctx.current);
    }
    this.popOpen();
    this.flushBugs(Phases.reducer, meta.id, target);
    os = this.listen.actionFinish;
    if (os.length !== 0) {
      observed ??= this.execution("action", def, comp.actions, value, meta, undefined);
      this.setSpecial(meta.id, observerPhase("finish"), target);
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).actionFinish?.(observed), "an observer");
      }
      this.endObservers(meta.id, "finish", target);
    }
    this.drainFifo(start);
    os = this.listen.actionSettled;
    if (os.length !== 0) {
      observed ??= this.execution("action", def, comp.actions, value, meta, undefined);
      this.setSpecial(meta.id, observerPhase("settled"), target);
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).actionSettled?.(observed), "an observer");
      }
      this.endObservers(meta.id, "settled", target);
    }
    return meta.id;
  }

  #executeQueued(
    target: number,
    value: unknown,
    causal: ExecutionId,
    component: number,
    emission: number,
    lowering: number,
  ): void {
    const now = this.last;
    const st = this.admit(target, value, undefined, causal, now);
    if (st instanceof Refused) {
      if (this.listen.actionRefused.length !== 0) {
        const origin = this.#origin(causal, component, emission, lowering);
        this.refused(target, value, { kind: "queued", origin }, st.by, now);
      }
      return;
    }
    this.runAction(
      target,
      st,
      value,
      this.#origin(causal, component, emission, lowering),
      undefined,
    );
  }

  #origin(causal: ExecutionId, component: number, emission: number, lowering: number): Origin {
    return {
      causal,
      component: this.mount(component).instance,
      emissionOrdinal: emission,
      loweringOrdinal: lowering,
    };
  }

  runEffect(target: number, value: unknown, origin: Origin): void {
    const def = this.mount(target);
    const comp = def.component;
    const meta = this.nextMeta(origin, undefined);
    this.executions++;
    let observed: Execution | undefined;
    let os = this.listen.effectStart;
    if (os.length !== 0) {
      observed = this.execution("effect", def, comp.effects, value, meta, undefined);
      this.setSpecial(meta.id, observerPhase("start"), target);
      const payload = { message: comp.effects as Message<unknown>, value };
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).effectStart?.(observed, payload), "an observer");
      }
      this.endObservers(meta.id, "start", target);
    }
    this.depth++;
    this.pushOpen(meta.id, Phases.handler, target);
    const handle = comp.handle;
    if (handle === undefined) throw new Error("causet: this component handles no Effects");
    const ctx = new EffectCtxImpl(this, target, meta);
    try {
      checkSynchronous(handle(ctx, value, meta), "an Effect handler");
    } finally {
      ctx.valid = false;
    }
    // The handler caught a dispatch's throw: nothing that was interrupted
    // resumes, and nothing after it runs.
    if (this.fault !== undefined) throw new FaultUnwind();
    this.popOpen();
    this.flushBugs(Phases.handler, meta.id, target);
    this.depth--;
    os = this.listen.effectFinish;
    if (os.length !== 0) {
      observed ??= this.execution("effect", def, comp.effects, value, meta, undefined);
      this.setSpecial(meta.id, observerPhase("finish"), target);
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).effectFinish?.(observed), "an observer");
      }
      this.endObservers(meta.id, "finish", target);
    }
  }

  push(
    category: number,
    target: number,
    value: unknown,
    causal: ExecutionId,
    component: number,
    emission: number,
    lowering: number,
  ): void {
    const i = this.fLength++;
    this.fCategory[i] = category;
    this.fTarget[i] = target;
    this.fValue[i] = value;
    this.fCausal[i] = causal;
    this.fComponent[i] = component;
    this.fEmission[i] = emission;
    this.fLowering[i] = lowering;
  }

  drainFifo(start: number): void {
    const end = this.fLength;
    if (start === end) return;
    this.depth++;
    for (let i = start; i < end; i++) {
      const value = this.fValue[i];
      // Nothing reads the slot again: dropping the value lets it be collected.
      this.fValue[i] = undefined;
      const target = this.fTarget[i] as number;
      const causal = this.fCausal[i] as number;
      const component = this.fComponent[i] as number;
      const emission = this.fEmission[i] as number;
      if (this.fCategory[i] === actionItem) {
        this.#executeQueued(
          target,
          value,
          causal,
          component,
          emission,
          this.fLowering[i] as number,
        );
      } else {
        this.runEffect(target, value, this.#origin(causal, component, emission, 0));
      }
    }
    this.depth--;
    this.fLength = start;
  }

  // Runs one Event as a root input; its execution.
  runEvent(env: Envelope): ExecutionId {
    if (env.session !== this.session) throw new Error("causet: an Event from another session");
    const target = env.target;
    const def = this.mount(target);
    const adapt = def.events.get(env.message);
    if (adapt === undefined) {
      throw new Error(`causet: ${def.path} never registered Event ${env.message.name}`);
    }
    const meta = this.nextMeta(undefined, undefined);
    this.rootTime = meta.time;
    this.executions++;
    let observed: Execution | undefined;
    let os = this.listen.eventStart;
    if (os.length !== 0) {
      observed = this.execution("event", def, env.message, env.value, meta, env.answers);
      this.setSpecial(meta.id, observerPhase("start"), target);
      const payload = { message: env.message, value: env.value };
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).eventStart?.(observed, payload), "an observer");
      }
      this.endObservers(meta.id, "start", target);
    }
    const start = this.fLength;
    this.pushOpen(meta.id, Phases.adapter, target);
    const port = new ActionPort(this, target, false, meta.id, target, 0);
    try {
      checkSynchronous(adapt(env.value, port), "an Event adapter");
    } finally {
      port.live = false;
    }
    this.popOpen();
    this.flushBugs(Phases.adapter, meta.id, target);
    os = this.listen.eventFinish;
    if (os.length !== 0) {
      observed ??= this.execution("event", def, env.message, env.value, meta, env.answers);
      this.setSpecial(meta.id, observerPhase("finish"), target);
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).eventFinish?.(observed), "an observer");
      }
      this.endObservers(meta.id, "finish", target);
    }
    this.drainFifo(start);
    os = this.listen.eventSettled;
    if (os.length !== 0) {
      observed ??= this.execution("event", def, env.message, env.value, meta, env.answers);
      this.setSpecial(meta.id, observerPhase("settled"), target);
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).eventSettled?.(observed), "an observer");
      }
      this.endObservers(meta.id, "settled", target);
    }
    return meta.id;
  }

  resolveSlot(parent: number, slot: Child<unknown, AnyComponent>): number {
    const def = this.mount(parent);
    const child = def.children.get(slot.name);
    if (child === undefined)
      throw new Error(`causet: slot ${slot.name} is not bound under ${def.path}`);
    if (this.mount(child).component !== slot.component) {
      throw new Error(`causet: slot ${slot.name} holds another type`);
    }
    return child;
  }

  // Tells the observers of a child's Action admitted inline (`inlineAction`)
  // or refused inline (`actionRefused`), inside the parent's reducer, which
  // runs within execution `at`. No special phase is set, since a reducer may
  // catch what they throw: an error carries its place instead, and bug
  // reports their tag. The record is made inside, since reading the Action's
  // kind is part of telling them. `rootGuardSkipped`: the mount has a root
  // guard that did not run on the call.
  tellInline(
    at: ExecutionId,
    mount: number,
    action: unknown,
    time: Timestamp,
    rootGuardSkipped: boolean,
  ): void {
    const def = this.mount(mount);
    const message = def.component.actions as Message<unknown>;
    try {
      const call: InlineCall = {
        path: def.path,
        instance: def.instance,
        message: message.name,
        kind: message.kind(action),
        within: at,
        time,
        rootGuardSkipped,
      };
      const payload: Payload = { message, value: action };
      const os = this.listen.inlineAction;
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).inlineAction?.(call, payload), "an observer");
      }
    } catch (e) {
      throw e instanceof ObserverPanic ? e : new ObserverPanic(at, "inline", mount, e);
    } finally {
      tagBugs(observerPhase("inline"), mount);
    }
  }

  // Tells the observers of the facts of a child called inline, as `tellInline`
  // does of the call.
  tellFactsInline(at: ExecutionId, mount: number, facts: unknown): void {
    const def = this.mount(mount);
    try {
      const info: FactsInfo = { path: def.path, instance: def.instance, at, facts };
      const os = this.listen.facts;
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).facts?.(info), "an observer");
      }
    } catch (e) {
      throw e instanceof ObserverPanic ? e : new ObserverPanic(at, "inline", mount, e);
    } finally {
      tagBugs(observerPhase("inline"), mount);
    }
  }

  tellRefusedInline(
    at: ExecutionId,
    mount: number,
    action: unknown,
    by: RefusedBy,
    time: Timestamp,
  ): void {
    const def = this.mount(mount);
    const message = def.component.actions as Message<unknown>;
    try {
      const refusal: Refusal = {
        path: def.path,
        instance: def.instance,
        message: message.name,
        kind: message.kind(action),
        sent: { kind: "inline", at },
        by,
        time,
      };
      const payload: Payload = { message, value: action };
      const os = this.listen.actionRefused;
      for (let i = 0; i < os.length; i++) {
        checkSynchronous((os[i] as Observer).actionRefused?.(refusal, payload), "an observer");
      }
    } catch (e) {
      throw e instanceof ObserverPanic ? e : new ObserverPanic(at, "refused", mount, e);
    } finally {
      tagBugs(observerPhase("refused"), mount);
    }
  }

  faultPlace(): { at: ExecutionId | undefined; phase: Phase; mount: number } {
    if (this.special)
      return { at: this.specialAt, phase: this.specialPhase, mount: this.specialMount };
    const top = this.openPhase.length - 1;
    if (top >= 0) {
      return {
        at: this.openAt[top],
        phase: this.openPhase[top] as Phase,
        mount: this.openMount[top] as number,
      };
    }
    return { at: undefined, phase: Phases.admission, mount: 0 };
  }

  // Records the fault of the throw `e`, unless one is recorded already: the
  // first wins. Its message is the error's and its place where it was thrown
  // (an observer's throw inside a reducer carries its own); the bug reports
  // made before it are told first, the bus closes, and the observers are
  // told, their throws ignored: nothing they do can undo or unwind past it.
  recordFault(e: unknown): void {
    if (this.fault !== undefined) return;
    let error = e;
    let place: { at: ExecutionId | undefined; phase: Phase; mount: number };
    if (e instanceof ObserverPanic) {
      this.faultLocation = e.location;
      error = e.error;
      place = { at: e.at, phase: observerPhase(e.boundary), mount: e.mount };
    } else {
      this.faultLocation = locationOf(e);
      place = this.faultPlace();
    }
    const message = errorMessage(error);
    try {
      this.flushBugs(place.phase, place.at, place.mount);
    } catch {
      // Reports are kept as far as they go; the fault comes first.
    }
    this.fault = message;
    // A faulted Store drains nothing again: its bus closes at once, so
    // Services' sends fail with `closed` rather than fill the worker lane.
    this.lanes.close();
    const info: FaultInfo = { phase: place.phase, at: place.at, message };
    this.notifyFault(info);
  }

  // A throw left the work an Effect's dispatch ran, and the handler may
  // catch it: the fault is recorded now, at its place, and the execution
  // stack, the FIFO stack and the depth are restored to the dispatch's.
  unwound(e: unknown, open: number, fifo: number, depth: number): void {
    this.recordFault(e);
    this.openAt.length = open;
    this.openPhase.length = open;
    this.openMount.length = open;
    for (let i = fifo; i < this.fLength; i++) this.fValue[i] = undefined;
    this.fLength = fifo;
    this.depth = depth;
    this.special = false;
  }

  // After a fault: nothing that was interrupted resumes.
  reset(): void {
    this.depth = 0;
    this.openAt.length = 0;
    this.openPhase.length = 0;
    this.openMount.length = 0;
    this.special = false;
    this.fValue.length = 0;
    this.fLength = 0;
  }
}

function sentAt(sent: SentFrom): ExecutionId | undefined {
  switch (sent.kind) {
    case "root":
      return undefined;
    case "queued":
      return sent.origin.causal;
    default:
      return sent.at;
  }
}

// ---------------------------------------------------------------------------
// Contexts

const mutating = 0;
const emitting = 1;
const finished = 2;

// What a reducer under a Harness emits into, instead of a Store's FIFO.
export interface Collected {
  readonly session: SessionId;
  readonly emissions: Emission<unknown, unknown, unknown>[];
}

export class ReducerCtx implements Ctx<unknown, unknown, unknown, unknown, unknown, unknown> {
  readonly meta: Meta;
  current: unknown;
  #phase = mutating;
  readonly #core: Core | undefined;
  readonly #harness: Collected | undefined;
  readonly #mount: number;
  readonly #facts: unknown;
  // The execution's counters, which the children it calls inline share:
  // they live on the context of the execution's own reducer.
  readonly #root: ReducerCtx;
  nextEmission = 0;
  nextRequest = 0;

  constructor(
    core: Core | undefined,
    harness: Collected | undefined,
    mount: number,
    state: unknown,
    facts: unknown,
    meta: Meta,
    root: ReducerCtx | undefined,
  ) {
    this.#core = core;
    this.#harness = harness;
    this.#mount = mount;
    this.current = state;
    this.#facts = facts;
    this.meta = meta;
    this.#root = root ?? this;
  }

  finish(): void {
    this.#phase = finished;
  }

  #live(what: string): void {
    if (this.#phase === finished) throw new Error(`causet: ${what} after the reducer returned`);
  }

  #mutating(what: string): void {
    if (this.#phase === mutating) return;
    if (this.#phase === emitting) {
      throw new Error(`causet: ${what} after the reducer started emitting`);
    }
    throw new Error(`causet: ${what} after the reducer returned`);
  }

  #emitting(what: string): void {
    this.#live(what);
    this.#phase = emitting;
  }

  get state(): unknown {
    this.#live("state");
    return this.current;
  }

  get facts(): unknown {
    this.#live("facts");
    if (this.#facts === noFacts) {
      throw new Error(
        "causet: no facts to read: never supplied (`readsFacts` and the slot's `facts`, or `Harness.facts`)",
      );
    }
    return this.#facts;
  }

  set(state: unknown): void {
    this.#mutating("set");
    this.current = state;
  }

  update(f: (state: unknown) => unknown): void {
    this.#mutating("update");
    this.current = f(this.current);
  }

  newRequest(): RequestId {
    this.#mutating("newRequest");
    const index = this.#root.nextRequest++;
    const session =
      this.#core === undefined ? (this.#harness as Collected).session : this.#core.session;
    return new RequestId(session, this.meta.id, index);
  }

  reduceChild<C extends AnyComponent>(slot: Child<unknown, C>, action: ActionOf<C>): Outcome {
    this.#mutating("reduceChild");
    const cc = slot.component;
    const core = this.#core;
    if (core === undefined) {
      const payload = { message: cc.actions as Message<unknown>, value: action };
      (this.#harness as Collected).emissions.push({
        kind: "inlineChild",
        call: { slot: slot.name, kind: cc.actions.kind(action), payload },
      });
      return "reduced";
    }
    const at = this.meta.id;
    const child = core.resolveSlot(this.#mount, slot);
    const def = core.mount(child);
    const now = this.meta.time;
    tagBugs(Phases.reducer, this.#mount);
    // The checks, in order: the child's State is there, its root guard, the
    // slot guard, the child's own `isEnabled`. The root guard runs only when
    // the root is the caller, the one context that holds the whole State;
    // below it, the caller takes on what the guard checks (`Registry.admit`).
    const l = def.lens as ErasedLens;
    const cs = l.get(this.current);
    if (cs === absent) {
      this.#refusedInline(core, child, action, "absent");
      return "refused";
    }
    const rootGuard = def.rootGuard;
    if (rootGuard !== undefined && this.#mount === 0) {
      let ok: boolean;
      try {
        // The root's State as its reducer has it now.
        ok = rootGuard(this.current, cs, action, now);
        checkSynchronous(ok, "a root guard");
      } finally {
        tagBugs(Phases.admission, 0);
      }
      if (!ok) {
        this.#refusedInline(core, child, action, "root-guard");
        return "refused";
      }
    }
    if (def.guard !== undefined) {
      let ok: boolean;
      try {
        ok = def.guard(this.current, action, now);
        checkSynchronous(ok, "a slot guard");
      } finally {
        tagBugs(Phases.admission, this.#mount);
      }
      if (!ok) {
        this.#refusedInline(core, child, action, "guard");
        return "refused";
      }
    }
    if (cc.isEnabled !== undefined) {
      let ok: boolean;
      try {
        ok = cc.isEnabled(cs, action, now);
        checkSynchronous(ok, "an enabling check");
      } finally {
        tagBugs(Phases.admission, child);
      }
      if (!ok) {
        this.#refusedInline(core, child, action, "component");
        return "refused";
      }
    }
    if (core.listen.inlineAction.length !== 0) {
      core.tellInline(at, child, action, now, rootGuard !== undefined && this.#mount !== 0);
    }
    let facts: unknown = noFacts;
    if (def.facts !== undefined) {
      try {
        // From this component's State as changed so far.
        facts = def.facts(this.current, action, now);
        checkSynchronous(facts, "a facts function");
      } finally {
        tagBugs(Phases.facts, this.#mount);
      }
      if (core.listen.facts.length !== 0) core.tellFactsInline(at, child, facts);
    }
    const cctx = new ReducerCtx(core, undefined, child, cs, facts, this.meta, this.#root);
    try {
      checkSynchronous(cc.reduce(cctx, action, this.meta), "a reducer");
    } finally {
      // The child's State goes back into this component's as the child
      // returns, or throws.
      tagBugs(Phases.reducer, child);
      cctx.finish();
      if (cctx.current !== cs) this.current = l.set(this.current, cctx.current);
    }
    return "reduced";
  }

  #refusedInline(core: Core, child: number, action: unknown, by: RefusedBy): void {
    if (core.listen.actionRefused.length === 0) return;
    core.tellRefusedInline(this.meta.id, child, action, by, this.meta.time);
  }

  #push(category: number, target: number, value: unknown): void {
    const core = this.#core as Core;
    core.push(category, target, value, this.meta.id, this.#mount, this.#root.nextEmission++, 0);
  }

  emitAction(action: unknown): void {
    this.#emitting("emitAction");
    if (this.#core === undefined)
      (this.#harness as Collected).emissions.push({ kind: "action", action });
    else this.#push(actionItem, this.#mount, action);
  }

  emitEffect(effect: unknown): void {
    this.#emitting("emitEffect");
    if (this.#core === undefined)
      (this.#harness as Collected).emissions.push({ kind: "effect", effect });
    else this.#push(effectItem, this.#mount, effect);
  }

  toChild<C extends AnyComponent>(slot: Child<unknown, C>, action: ActionOf<C>): void {
    this.#emitting("toChild");
    const core = this.#core;
    if (core === undefined) {
      const message = slot.component.actions as Message<unknown>;
      (this.#harness as Collected).emissions.push({
        kind: "toChild",
        call: { slot: slot.name, kind: message.kind(action), payload: { message, value: action } },
      });
      return;
    }
    this.#push(actionItem, core.resolveSlot(this.#mount, slot), action);
  }

  emitOutput(output: unknown): void {
    this.#emitting("emitOutput");
    const core = this.#core;
    if (core === undefined) {
      (this.#harness as Collected).emissions.push({ kind: "output", output });
      return;
    }
    const ordinal = this.#root.nextEmission++;
    const def = core.mount(this.#mount);
    if (def.parent === -1)
      throw new Error("causet: the root has no parent; its Output must be never");
    const lower = def.lower;
    if (lower === undefined) throw new Error(`causet: no Output lowerer bound for ${def.path}`);
    tagBugs(Phases.reducer, this.#mount);
    // Lowered in place by the parent's lowerer: its Actions carry the
    // child's origin, with the Output's ordinal and their own.
    const port = new ActionPort(core, def.parent, true, this.meta.id, this.#mount, ordinal);
    try {
      checkSynchronous(lower(output, port), "an Output lowerer");
    } finally {
      tagBugs(Phases.reducer, def.parent);
      port.live = false;
    }
  }
}

// An Action-only port, given to an Output lowerer (scoped to the parent) or
// an Event adapter (scoped to its own mount).
class ActionPort implements Port<unknown, unknown> {
  live = true;
  readonly #core: Core;
  readonly #target: number;
  readonly #lowering: boolean;
  readonly #causal: ExecutionId;
  readonly #component: number;
  readonly #emission: number;
  #next = 0;

  constructor(
    core: Core,
    target: number,
    lowering: boolean,
    causal: ExecutionId,
    component: number,
    emission: number,
  ) {
    this.#core = core;
    this.#target = target;
    this.#lowering = lowering;
    this.#causal = causal;
    this.#component = component;
    this.#emission = emission;
  }

  #live(): void {
    if (!this.live) throw new Error("causet: a port used after its lowerer or adapter returned");
  }

  emitAction(action: unknown): void {
    this.#live();
    this.#push(this.#target, action);
  }

  toChild<C extends AnyComponent>(slot: Child<unknown, C>, action: ActionOf<C>): void {
    this.#live();
    this.#push(this.#core.resolveSlot(this.#target, slot), action);
  }

  #push(target: number, action: unknown): void {
    const n = this.#next++;
    // A lowered Action keeps its Output's ordinal and counts its own; an
    // adapted one takes the next ordinal of its Event's execution.
    if (this.#lowering) {
      this.#core.push(actionItem, target, action, this.#causal, this.#component, this.#emission, n);
    } else {
      this.#core.push(actionItem, target, action, this.#causal, this.#component, n, 0);
    }
  }
}

class EffectCtxImpl implements EffectCtx<unknown, unknown, unknown, unknown, unknown> {
  valid = true;
  readonly meta: Meta;
  readonly #core: Core;
  readonly #mount: number;
  // The execution stack's and the FIFO stack's lengths while the handler
  // runs, which a dispatch restores when a throw leaves it.
  readonly #open: number;
  readonly #fifo: number;
  #nextEmission = 0;

  constructor(core: Core, mount: number, meta: Meta) {
    this.#core = core;
    this.#mount = mount;
    this.meta = meta;
    this.#open = core.openPhase.length;
    this.#fifo = core.fLength;
  }

  #live(): void {
    if (!this.valid) throw new Error("causet: an Effect context used after its handler returned");
  }

  get state(): unknown {
    this.#live();
    const s = this.#core.stateGet(this.#mount);
    return s === absent ? undefined : s;
  }

  get service(): unknown {
    this.#live();
    const s = this.#core.serviceGet(this.#mount);
    if (s === absent) {
      throw new Error(
        `causet: no Service projection reaches ${this.#core.mount(this.#mount).path}`,
      );
    }
    return s;
  }

  // Admission first; an ordinal is claimed only for an admitted Action. A
  // throw that leaves the work it ran faults the Store here, at its place,
  // whether or not the handler catches it; the stacks and the depth are
  // restored to the handler's before it goes on. Once faulted, it runs
  // nothing.
  dispatch(action: unknown): DispatchOutcome {
    this.#live();
    const core = this.#core;
    if (core.fault !== undefined) return "faulted";
    try {
      const id = this.meta.id;
      core.flushBugs(Phases.handler, id, this.#mount);
      const now = core.last;
      const st = core.admit(this.#mount, action, id, id, now);
      if (st instanceof Refused) {
        if (core.listen.actionRefused.length !== 0)
          core.refused(this.#mount, action, { kind: "effect", at: id }, st.by, now);
        return "disabled";
      }
      const origin: Origin = {
        causal: id,
        component: core.mount(this.#mount).instance,
        emissionOrdinal: this.#nextEmission++,
        loweringOrdinal: 0,
      };
      core.runAction(this.#mount, st, action, origin, undefined);
      return "executed";
    } catch (e) {
      // The handler's depth is its own execution's.
      core.unwound(e, this.#open, this.#fifo, this.meta.depth);
      throw e;
    }
  }

  reply<Ev>(message: Message<Ev>): Reply<Ev> {
    this.#live();
    const core = this.#core;
    const def = core.mount(this.#mount);
    if (!def.events.has(message as Message<unknown>)) {
      throw new Error(`causet: ${def.path} never registered Event ${message.name}`);
    }
    return Reply.make(core.lanes, core.session, message, this.#mount, def.instance, this.meta.id);
  }
}

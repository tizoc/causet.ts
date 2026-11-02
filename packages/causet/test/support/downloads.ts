// The downloads scenario the Rust tests' `common` module defines, shared by
// several test files: a `downloader` with Effects mounted twice (`/a`, `/b`)
// sharing one download Service, and a `counter` leaf with no Effects. Its
// messages print in the Rust port's `Debug` forms, by printers given to
// their descriptors.
//
// JavaScript has one thread, so the other ports' "send from the Store's
// thread" is a send made during the Store's run: `within` runs a function
// inside an Effect handler, where its sends take the Store lane. A send made
// from the test's own code, between root inputs, is a worker's.

import assert from "node:assert/strict";
import { eventBus } from "../../src/hosting/index.ts";
import {
  type Clock,
  child,
  component,
  Debug,
  type DispatchResult,
  type DrainResult,
  field,
  type Message,
  type Mount,
  message,
  Registry,
  type Reply,
  RequestId,
  rootPath,
  type SendResult,
  type Sink,
  Store,
} from "../../src/index.ts";
import { TraceLog } from "../../src/observers/index.ts";
import { driveUntil } from "./driver.ts";

// ---------------------------------------------------------------------------
// Messages

export type DownloadEvent =
  | { readonly kind: "download.done"; readonly request: RequestId; readonly bytes: number }
  | { readonly kind: "download.pushed"; readonly note: string };

export const downloadEvents: Message<DownloadEvent> = message<DownloadEvent>("download.event", {
  debug: (e) =>
    e.kind === "download.done"
      ? Debug.record("Done", [
          ["request", Debug.debugValue(e.request)],
          ["bytes", Debug.int(e.bytes)],
        ])
      : Debug.record("Pushed", [["note", Debug.string(e.note)]]),
});

export const pushed = (note: string): DownloadEvent => ({ kind: "download.pushed", note });

/** Adapted by nobody: the downloader never registers it. */
export type Ping = { readonly kind: "ping" };
export const pings = message<Ping>("ping");

export type DownloaderAction =
  | { readonly kind: "downloader.fetch"; readonly url: string }
  | { readonly kind: "downloader.completed"; readonly request: RequestId; readonly bytes: number }
  | { readonly kind: "downloader.finished"; readonly url: string; readonly bytes: number }
  | { readonly kind: "downloader.probe" }
  | { readonly kind: "downloader.note"; readonly n: number }
  | { readonly kind: "downloader.bad_reply" }
  | { readonly kind: "downloader.pushed"; readonly note: string }
  /** Throws in the reducer. */
  | { readonly kind: "downloader.crash" }
  /** Its Effect dispatches `note 7`, then throws in the handler. */
  | { readonly kind: "downloader.crash_in_handler" }
  /** Throws in the enabling check. */
  | { readonly kind: "downloader.explode" }
  /** Runs `run` in its Effect's handler: during the Store's run. */
  | { readonly kind: "downloader.within"; readonly run: () => void };

export const downloaderActions = message<DownloaderAction>("downloader.action", {
  debug: (a) => {
    switch (a.kind) {
      case "downloader.fetch":
        return Debug.tuple("Fetch", [Debug.string(a.url)]);
      case "downloader.completed":
        return Debug.record("Completed", [
          ["request", Debug.debugValue(a.request)],
          ["bytes", Debug.int(a.bytes)],
        ]);
      case "downloader.finished":
        return Debug.record("Finished", [
          ["url", Debug.string(a.url)],
          ["bytes", Debug.int(a.bytes)],
        ]);
      case "downloader.note":
        return Debug.tuple("Note", [Debug.int(a.n)]);
      case "downloader.pushed":
        return Debug.tuple("Pushed", [Debug.string(a.note)]);
      default:
        return Debug.debugValue(a);
    }
  },
});

export type DownloaderEffect =
  | { readonly kind: "downloader.effect.fetch"; readonly request: RequestId; readonly url: string }
  | { readonly kind: "downloader.effect.probe" }
  | { readonly kind: "downloader.effect.bad_reply" }
  | { readonly kind: "downloader.effect.crash_in_handler" }
  | { readonly kind: "downloader.effect.within"; readonly run: () => void };

export const downloaderEffects = message<DownloaderEffect>("downloader.effect", {
  debug: (e) => {
    switch (e.kind) {
      case "downloader.effect.fetch":
        return Debug.record("Fetch", [
          ["request", Debug.debugValue(e.request)],
          ["url", Debug.string(e.url)],
        ]);
      case "downloader.effect.probe":
        return "Probe";
      case "downloader.effect.bad_reply":
        return "BadReply";
      case "downloader.effect.crash_in_handler":
        return "CrashInHandler";
      case "downloader.effect.within":
        return "Within";
    }
  },
});

// ---------------------------------------------------------------------------
// The Service: a capability, held as an object of functions.

export interface DownloadService {
  fetch(request: RequestId, url: string, reply: Reply<DownloadEvent>): void;
}

/** Replies later, from a timer callback: outside the Store's run, as a worker thread does. */
export function threaded(duplicate: boolean): DownloadService {
  return {
    fetch(request, url, reply) {
      setTimeout(async () => {
        const done: DownloadEvent = { kind: "download.done", request, bytes: url.length };
        assert.ok((await reply.sendTimeout(done, 1000)).ok, "worker lane");
        if (duplicate) assert.ok((await reply.sendTimeout(done, 1000)).ok, "worker lane");
      }, 0);
    },
  };
}

/** Replies at once, during the Store's run. */
export const inline: DownloadService = {
  fetch(request, url, reply) {
    const sent = reply.trySend({ kind: "download.done", request, bytes: url.length });
    if (!sent.ok) throw new Error("the Store lane is never full");
  },
};

// ---------------------------------------------------------------------------
// Downloader

export interface DownloaderState {
  /** In request order. */
  readonly pending: ReadonlyArray<readonly [RequestId, string]>;
  readonly done: ReadonlyArray<readonly [string, number]>;
  readonly stale: readonly RequestId[];
  readonly notes: readonly number[];
  readonly pushed: readonly string[];
}

export const emptyDownloader: DownloaderState = {
  pending: [],
  done: [],
  stale: [],
  notes: [],
  pushed: [],
};

export const downloader = component<DownloaderState, DownloadService>()({
  name: "downloader",
  actions: downloaderActions,
  effects: downloaderEffects,
  isEnabled(_, action) {
    if (action.kind === "downloader.note" && action.n === 0) return false;
    if (action.kind === "downloader.explode") throw new Error("admission exploded");
    return true;
  },
  reduce(ctx, action) {
    switch (action.kind) {
      case "downloader.fetch": {
        const request = ctx.newRequest();
        ctx.update((s) => ({ ...s, pending: [...s.pending, [request, action.url] as const] }));
        ctx.emitEffect({ kind: "downloader.effect.fetch", request, url: action.url });
        break;
      }
      case "downloader.completed": {
        const s = ctx.state;
        const found = s.pending.find(([r]) => r.equals(action.request));
        if (found !== undefined) {
          ctx.set({ ...s, pending: s.pending.filter(([r]) => !r.equals(action.request)) });
          ctx.emitAction({ kind: "downloader.finished", url: found[1], bytes: action.bytes });
        } else {
          ctx.set({ ...s, stale: [...s.stale, action.request] });
        }
        break;
      }
      case "downloader.finished":
        ctx.update((s) => ({ ...s, done: [...s.done, [action.url, action.bytes] as const] }));
        break;
      case "downloader.probe":
        ctx.emitEffect({ kind: "downloader.effect.probe" });
        break;
      case "downloader.note":
        ctx.update((s) => ({ ...s, notes: [...s.notes, action.n] }));
        break;
      case "downloader.bad_reply":
        ctx.emitEffect({ kind: "downloader.effect.bad_reply" });
        break;
      case "downloader.pushed":
        ctx.update((s) => ({ ...s, pushed: [...s.pushed, action.note] }));
        break;
      case "downloader.crash":
        throw new Error("downloader crashed");
      case "downloader.crash_in_handler":
        ctx.emitEffect({ kind: "downloader.effect.crash_in_handler" });
        break;
      case "downloader.explode":
        throw new Error("unreachable: refused by its enabling check");
      case "downloader.within":
        ctx.emitEffect({ kind: "downloader.effect.within", run: action.run });
        break;
    }
  },
  handle(ctx, effect) {
    switch (effect.kind) {
      case "downloader.effect.fetch":
        ctx.service.fetch(effect.request, effect.url, ctx.reply(downloadEvents));
        break;
      case "downloader.effect.probe":
        if (ctx.dispatch({ kind: "downloader.note", n: 0 }) !== "disabled") {
          throw new Error("assertion failed: Note(0) should be Disabled");
        }
        if (ctx.dispatch({ kind: "downloader.note", n: 1 }) !== "executed") {
          throw new Error("assertion failed: Note(1) should be Executed");
        }
        break;
      case "downloader.effect.bad_reply":
        ctx.reply(pings);
        break;
      case "downloader.effect.crash_in_handler":
        ctx.dispatch({ kind: "downloader.note", n: 7 });
        throw new Error("handler crashed");
      case "downloader.effect.within":
        effect.run();
        break;
    }
  },
  register(r) {
    r.event(downloadEvents, (ev, port) => {
      if (ev.kind === "download.done") {
        port.emitAction({ kind: "downloader.completed", request: ev.request, bytes: ev.bytes });
      } else {
        port.emitAction({ kind: "downloader.pushed", note: ev.note });
      }
    });
  },
});

// ---------------------------------------------------------------------------
// Counter: a leaf with no Effects, so no Service binding.

export interface CounterState {
  readonly n: number;
}

export type Inc = { readonly kind: "counter.inc" };
export const incs = message<Inc>("counter.action");
export const inc: Inc = { kind: "counter.inc" };

export const counter = component<CounterState>()({
  name: "counter",
  actions: incs,
  reduce(ctx) {
    ctx.update((s) => ({ n: s.n + 1 }));
  },
});

// ---------------------------------------------------------------------------
// App

export interface AppState {
  readonly a: DownloaderState;
  readonly b: DownloaderState;
  readonly counter: CounterState;
}

export interface AppServices {
  readonly downloads: DownloadService;
}

export type Noop = { readonly kind: "app.noop" };
export const noops = message<Noop>("app.action");

export const aSlot = child<AppState>()("a", downloader);
export const bSlot = child<AppState>()("b", downloader);
export const counterSlot = child<AppState>()("counter", counter);

export const app = component<AppState, AppServices>()({
  name: "app",
  actions: noops,
  reduce() {},
  register(r) {
    // Both mounts project the same Service field: one shared Service.
    r.child(aSlot, { lens: field("a"), service: (svc) => svc.downloads });
    r.child(bSlot, { lens: field("b"), service: (svc) => svc.downloads });
    r.child(counterSlot, { lens: field("counter") });
  },
});

export const emptyApp: AppState = { a: emptyDownloader, b: emptyDownloader, counter: { n: 0 } };

// ---------------------------------------------------------------------------
// Fixture

export type DownloaderMount = Mount<typeof downloader>;

export interface Fixture {
  readonly store: Store<AppState, AppServices>;
  readonly sink: Sink;
  /** The fixture's own trace, installed first. */
  readonly log: TraceLog;
  readonly a: DownloaderMount;
  readonly b: DownloaderMount;
  readonly counter: Mount<typeof counter>;
}

export function protocol() {
  const registry = new Registry<AppState, AppServices>();
  registry.root(app);
  return registry.freezeOrThrow();
}

export function fixture(
  downloads: DownloadService,
  workerCapacity: number,
  options: { readonly clock?: Clock; readonly state?: AppState } = {},
): Fixture {
  const proto = protocol();
  const { sink, inbox } = eventBus(proto, { workerCapacity });
  const store = Store.createOrThrow(proto, {
    state: options.state ?? emptyApp,
    services: { downloads },
    inbox,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  const log = new TraceLog();
  store.addObserver(log);
  const root = rootPath(app);
  return {
    store,
    sink,
    log,
    a: proto.resolveOrThrow(root.child(aSlot)),
    b: proto.resolveOrThrow(root.child(bSlot)),
    counter: proto.resolveOrThrow(root.child(counterSlot)),
  };
}

/** Runs `run` during the Store's run, inside an Effect handler at `/a`. */
export function within(f: Fixture, run: () => void): void {
  f.store.dispatchOrThrow(f.a, { kind: "downloader.within", run });
}

/** Drains until `done` holds of the State, waiting for Events as they come. */
export function drainUntil(
  store: Store<AppState, AppServices>,
  done: (state: AppState) => boolean,
): Promise<void> {
  return driveUntil(store, done);
}

// ---------------------------------------------------------------------------
// Results, in words

export function sendText<Ev>(
  r: SendResult<Ev>,
  show: (ev: Ev) => string = Debug.debugValue,
): string {
  return r.ok ? "Ok" : `${r.error.kind} ${show(r.error.event)}`;
}

export function dispatchText(r: DispatchResult): string {
  if (r.ok) return r.outcome;
  return r.error.kind === "faulted" ? `faulted: ${r.error.message}` : r.error.kind;
}

export function drainText(r: DrainResult): string {
  if (r.ok) return `Ok ${r.delivered}`;
  return r.error.kind === "faulted" ? `faulted: ${r.error.message}` : r.error.kind;
}

/** Waits `ms` milliseconds, letting timers and I/O callbacks run. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { RequestId };

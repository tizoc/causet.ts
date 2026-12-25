// Baseline benchmarks, the Rust port's benches/baseline.rs (and the OCaml
// port's bench/baseline.ml) scenario for scenario. Run with
// `node bench/baseline.ts`. Each scenario runs several rounds on a fresh
// Store and reports the median time per execution (every Action, Effect and
// Event the Store runs counts once). A hand-written scheduler over one
// tagged union runs the queued-Action scenario as the reference point for
// the cost of the kernel's generality.
//
// V8 cannot count allocations, so the bytes per execution are read off the
// heap instead, as the reporting bench does: the script restarts Node with
// `--expose-gc` and a young generation large enough that a round runs with
// no collection, and the heap's growth over the round (with the growth of
// ArrayBuffer backing stores, which live outside the heap: the 4 KiB
// payloads) is what it allocated. The memory round is the full round when
// no collection happens in it (a GC profile tells), else the largest
// halving of it that runs without one.
//
// One difference from the other ports: a Store here is single-threaded and
// owns no lane between root inputs, so a send made outside a root input
// goes to the worker lane. "Event drain, Store lane" sends with `trySendTo`
// from outside a run, as the Rust bench does from the thread that owns the
// Store, and its Events take the worker lane; "Event drain, worker lane"
// sends with `trySendToAsWorker`.
//
// `CAUSET_BENCH=<text>` runs only the scenarios whose name contains it (and
// the reference), and `CAUSET_BENCH_ROUNDS=<n>` sets the rounds.

import { spawnSync } from "node:child_process";
import { GCProfiler, getHeapStatistics } from "node:v8";
import {
  child,
  component,
  field,
  type Mount,
  message,
  type Port,
  type Protocol,
  Registry,
  rootPath,
  type Sink,
  Store,
} from "causet";
import { eventBus } from "causet/hosting";
import { Logger, type Observer, Stats } from "causet/observers";

const FLAGS = ["--expose-gc", "--min-semi-space-size=64", "--max-semi-space-size=64"];
const collect = (globalThis as { gc?: () => void }).gc;
if (collect === undefined) {
  const r = spawnSync(process.execPath, [...FLAGS, ...process.argv.slice(1)], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
const gc: () => void = collect ?? (() => {});

// ---------------------------------------------------------------------------
// Messages

type BenchAction =
  /** n queued Actions to self. */
  | { readonly kind: "bench.fan"; readonly n: number }
  /** A small payload. */
  | { readonly kind: "bench.noop"; readonly n: number }
  /** n queued Actions the enabling check refuses. */
  | { readonly kind: "bench.refused_fan"; readonly n: number }
  | { readonly kind: "bench.refused" }
  /** n pairs of a queued Effect and a queued Action. */
  | { readonly kind: "bench.mixed"; readonly n: number }
  /** n inline child calls. */
  | { readonly kind: "bench.inline_children"; readonly n: number }
  /** n queued child sends. */
  | { readonly kind: "bench.queued_children"; readonly n: number }
  /** n inline child calls, each reporting an Output lowered to 4 Actions. */
  | { readonly kind: "bench.fanout"; readonly n: number }
  /** One Effect dispatching n synchronous children. */
  | { readonly kind: "bench.sync_children"; readonly n: number }
  /** n queued Actions carrying 4 KiB each. */
  | { readonly kind: "bench.large_fan"; readonly n: number }
  | { readonly kind: "bench.large"; readonly payload: Uint8Array };

type BenchEffect =
  | { readonly kind: "bench.noop" }
  | { readonly kind: "bench.sync"; readonly n: number };

interface Tick {
  readonly n: number;
}

type KidAction = { readonly kind: "kid.ping" } | { readonly kind: "kid.emit" };
type Done = { readonly kind: "kid.done" };

const benchAction = message<BenchAction>("bench.action");
const benchEffect = message<BenchEffect>("bench.effect");
const tick = message<Tick>("bench.tick", { kind: () => "bench.tick" });
const kidAction = message<KidAction>("kid.action");
const kidDone = message<Done>("kid.done");

const ping: KidAction = { kind: "kid.ping" };
const emit: KidAction = { kind: "kid.emit" };
const done: Done = { kind: "kid.done" };
const refused: BenchAction = { kind: "bench.refused" };
const noopEffect: BenchEffect = { kind: "bench.noop" };
const noop = (n: number): BenchAction => ({ kind: "bench.noop", n });

// ---------------------------------------------------------------------------
// Components

interface KidState {
  readonly pings: number;
}

const bumpPings = (s: KidState): KidState => ({ pings: s.pings + 1 });

const kid = component<KidState>()({
  name: "kid",
  actions: kidAction,
  outputs: kidDone,
  reduce(ctx, action) {
    ctx.update(bumpPings);
    if (action.kind === "kid.emit") ctx.emitOutput(done);
  },
});

interface BenchState {
  readonly count: number;
  readonly bytes: number;
  readonly a: KidState;
  readonly b: KidState;
}

interface BenchServices {
  effects: number;
}

const aSlot = child<BenchState>()("a", kid);
const bSlot = child<BenchState>()("b", kid);

function lowerDone(_: Done, port: Port<BenchAction, BenchState>): void {
  for (let i = 0; i < 4; i++) port.emitAction(noop(i));
}

const bumpCount = (s: BenchState): BenchState => ({ ...s, count: s.count + 1 });

const bench = component<BenchState, BenchServices>()({
  name: "bench",
  actions: benchAction,
  effects: benchEffect,
  isEnabled: (_, action) => action.kind !== "bench.refused",
  reduce(ctx, action) {
    ctx.update(bumpCount);
    switch (action.kind) {
      case "bench.fan":
        for (let i = 0; i < action.n; i++) ctx.emitAction(noop(i));
        break;
      case "bench.refused_fan":
        for (let i = 0; i < action.n; i++) ctx.emitAction(refused);
        break;
      case "bench.mixed":
        for (let i = 0; i < action.n; i++) {
          ctx.emitEffect(noopEffect);
          ctx.emitAction(noop(i));
        }
        break;
      case "bench.inline_children":
        for (let i = 0; i < action.n; i++) ctx.reduceChild(aSlot, ping);
        break;
      case "bench.queued_children":
        for (let i = 0; i < action.n; i++) ctx.toChild(aSlot, ping);
        break;
      case "bench.fanout":
        for (let i = 0; i < action.n; i++) ctx.reduceChild(aSlot, emit);
        break;
      case "bench.sync_children":
        ctx.emitEffect({ kind: "bench.sync", n: action.n });
        break;
      case "bench.large_fan":
        for (let i = 0; i < action.n; i++) {
          ctx.emitAction({ kind: "bench.large", payload: new Uint8Array(4096).fill(7) });
        }
        break;
      case "bench.large": {
        const length = action.payload.length;
        ctx.update((s) => ({ ...s, bytes: s.bytes + length }));
        break;
      }
      case "bench.noop":
      case "bench.refused":
        break;
    }
  },
  handle(ctx, effect) {
    ctx.service.effects += 1;
    if (effect.kind === "bench.sync") {
      for (let i = 0; i < effect.n; i++) ctx.dispatch(noop(i));
    }
  },
  register(r) {
    r.event(tick, (t, port) => port.emitAction(noop(t.n)));
    r.child(aSlot, { lens: field("a"), onOutput: lowerDone });
    r.child(bSlot, { lens: field("b"), onOutput: lowerDone });
  },
});

// ---------------------------------------------------------------------------
// Fixture

function protocol(): Protocol<BenchState, BenchServices> {
  const registry = new Registry<BenchState, BenchServices>();
  registry.root(bench);
  return registry.freezeOrThrow();
}

const p = protocol();
const root = rootPath(bench);
const rootMount = p.resolveOrThrow(root);
const aMount = p.resolveOrThrow(root.child(aSlot));
const bMount = p.resolveOrThrow(root.child(bSlot));

interface Fixture {
  readonly store: Store<BenchState, BenchServices>;
  readonly sink: Sink;
}

function fixture(): Fixture {
  const { sink, inbox } = eventBus(p, { workerCapacity: 1 << 16 });
  const store = Store.createOrThrow(p, {
    state: { count: 0, bytes: 0, a: { pings: 0 }, b: { pings: 0 } },
    services: { effects: 0 },
    inbox,
  });
  return { store, sink };
}

// ---------------------------------------------------------------------------
// Harness

function env(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

const rounds = env("CAUSET_BENCH_ROUNDS", 7);
const filter = process.env.CAUSET_BENCH;

function selected(name: string): boolean {
  return name.startsWith("reference") || filter === undefined || name.includes(filter);
}

/** Root inputs per round; each fans out to `FAN` items. */
const ROOTS = 1_000;
const FAN = 100;

// Keeps results reachable, so the compiler cannot drop the work.
let blackBox: unknown;

/** A round made ready: `run` is what is measured, `executions` read after it. */
interface Prepared {
  readonly run: () => void;
  readonly executions: () => number;
}

/** A scenario: a round of `roots` root inputs (scaled down for the memory round). */
type Scenario = (roots: number) => Prepared;

interface Row {
  readonly name: string;
  readonly ns: number;
  readonly bytes: number;
  readonly executions: number;
}

function timed(round: Prepared): { ns: number; executions: number } {
  gc();
  const start = process.hrtime.bigint();
  round.run();
  const elapsed = Number(process.hrtime.bigint() - start);
  const executions = round.executions();
  return { ns: elapsed / executions, executions };
}

// The bytes per execution of the largest round, from `ROOTS` root inputs
// down by halves, that runs with no collection.
function allocated(scenario: Scenario): number {
  for (let roots = ROOTS; roots >= 1; roots = Math.floor(roots / 2)) {
    const round = scenario(roots);
    gc();
    gc();
    const profiler = new GCProfiler();
    const heap = getHeapStatistics().used_heap_size;
    const buffers = process.memoryUsage().arrayBuffers;
    profiler.start();
    round.run();
    const grown =
      getHeapStatistics().used_heap_size - heap + (process.memoryUsage().arrayBuffers - buffers);
    const gcs = profiler.stop()?.statistics.length ?? 0;
    if (gcs === 0) return grown / round.executions();
  }
  return Number.NaN;
}

// Runs `scenario` several times: the median time per execution; then the
// bytes per execution of a round with no collection.
function measure(name: string, scenario: Scenario): Row | undefined {
  if (!selected(name)) return undefined;
  timed(scenario(ROOTS));
  const samples = Array.from({ length: rounds }, () => timed(scenario(ROOTS)));
  samples.sort((a, b) => a.ns - b.ns);
  const median = samples[Math.floor(rounds / 2)] as { ns: number; executions: number };
  return { name, ns: median.ns, bytes: allocated(scenario), executions: median.executions };
}

/** A round on a fresh Store, with `observer` added; executions from the Store, unless `counted` gives them. */
function storeRound(
  run: (f: Fixture, roots: number) => void,
  options: { observer?: () => Observer; counted?: (roots: number) => number } = {},
): Scenario {
  return (roots) => {
    const f = fixture();
    if (options.observer !== undefined) f.store.addObserver(options.observer());
    return {
      run: () => {
        run(f, roots);
        blackBox = f.store.state.count;
      },
      executions: () => options.counted?.(roots) ?? f.store.executions,
    };
  };
}

function dispatchRoots(f: Fixture, roots: number, action: () => BenchAction): void {
  for (let i = 0; i < roots; i++) {
    const r = f.store.dispatchTo(rootMount, action());
    if (!r.ok || r.outcome !== "executed") throw new Error("a root input was not executed");
  }
}

function drain(f: Fixture): void {
  for (;;) {
    const r = f.store.drainEvents(1024);
    if (!r.ok) throw new Error("drain failed");
    if (r.delivered === 0) return;
  }
}

// ---------------------------------------------------------------------------
// The reference: one tagged union, one switch, one FIFO per execution, the
// same depth-first order and the same causal metadata, no erasure. Like the
// Store with no observers, it counts executions and keeps no metadata.

type Act =
  | { readonly kind: "fan"; readonly n: number }
  | { readonly kind: "noop"; readonly x: number };

interface RefMeta {
  readonly id: number;
  readonly causal: number;
  readonly ordinal: number;
}

class Reference {
  last = 0;
  count = 0;
  executions = 0;

  execute(action: Act, causalId: number | undefined, ordinal: number): void {
    this.last += 1;
    const id = this.last;
    const meta: RefMeta = { id, causal: causalId ?? id, ordinal };
    blackBox = meta;
    this.executions += 1;
    this.count += 1;
    const fifo: Act[] = [];
    switch (action.kind) {
      case "fan":
        for (let i = 0; i < action.n; i++) fifo.push({ kind: "noop", x: i });
        break;
      case "noop":
        blackBox = action.x;
        break;
    }
    for (let i = 0; i < fifo.length; i++) this.execute(fifo[i] as Act, id, i);
  }
}

// ---------------------------------------------------------------------------

const attempts = (roots: number): number => roots * (FAN + 1);
const stats = (): Observer => new Stats();
// No log sink is set: every level check says no, which is the price measured.
const logger = (): Observer => new Logger();

const scenarios: Array<[string, Scenario]> = [
  [
    "reference: static union, queued Actions",
    (roots) => {
      const s = new Reference();
      return {
        run: () => {
          for (let i = 0; i < roots; i++) s.execute({ kind: "fan", n: FAN }, undefined, 0);
          blackBox = s.count;
        },
        executions: () => s.executions,
      };
    },
  ],
  [
    "queued Actions (small payload)",
    storeRound((f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.fan", n: FAN }))),
  ],
  [
    "queued Actions, Stats observer",
    storeRound((f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.fan", n: FAN })), {
      observer: stats,
    }),
  ],
  [
    "queued Actions, Logger, logging off",
    storeRound((f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.fan", n: FAN })), {
      observer: logger,
    }),
  ],
  [
    "queued Actions (4 KiB payload)",
    storeRound((f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.large_fan", n: FAN }))),
  ],
  // Refusals and inline calls make no execution: each attempt counts.
  [
    "refused Actions (per refusal)",
    storeRound(
      (f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.refused_fan", n: FAN })),
      { counted: attempts },
    ),
  ],
  [
    "refused Actions, Stats observer",
    storeRound(
      (f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.refused_fan", n: FAN })),
      { observer: stats, counted: attempts },
    ),
  ],
  [
    "refused Actions, Logger, logging off",
    storeRound(
      (f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.refused_fan", n: FAN })),
      { observer: logger, counted: attempts },
    ),
  ],
  [
    "Effects and Actions, interleaved",
    storeRound((f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.mixed", n: FAN / 2 }))),
  ],
  [
    "inline child calls (per call)",
    storeRound(
      (f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.inline_children", n: FAN })),
      { counted: attempts },
    ),
  ],
  [
    "inline child calls, Logger, logging off",
    storeRound(
      (f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.inline_children", n: FAN })),
      { observer: logger, counted: attempts },
    ),
  ],
  [
    "queued child sends",
    storeRound((f, roots) =>
      dispatchRoots(f, roots, () => ({ kind: "bench.queued_children", n: FAN })),
    ),
  ],
  [
    "Output fan-out (1 Output -> 4 Actions)",
    storeRound((f, roots) => dispatchRoots(f, roots, () => ({ kind: "bench.fanout", n: FAN / 4 }))),
  ],
  [
    "synchronous Effect children",
    storeRound((f, roots) =>
      dispatchRoots(f, roots, () => ({ kind: "bench.sync_children", n: FAN })),
    ),
  ],
  [
    "two mounts, alternating root inputs",
    storeRound((f, roots) => {
      for (let i = 0; i < roots * FAN; i++) {
        const mount: Mount<typeof kid> = i % 2 === 0 ? aMount : bMount;
        const r = f.store.dispatchTo(mount, ping);
        if (!r.ok) throw new Error("a root input failed");
      }
    }),
  ],
  [
    "Event drain, Store lane",
    storeRound((f, roots) => {
      for (let i = 0; i < (roots * FAN) / 2; i++) {
        if (!f.sink.trySendTo(rootMount, tick, { n: i }).ok) throw new Error("send");
      }
      drain(f);
    }),
  ],
  [
    "Event drain, worker lane",
    storeRound((f, roots) => {
      for (let i = 0; i < (roots * FAN) / 2; i++) {
        if (!f.sink.trySendToAsWorker(rootMount, tick, { n: i }).ok) throw new Error("send");
      }
      drain(f);
    }),
  ],
];

const rows: Row[] = [];
for (const [name, scenario] of scenarios) {
  const row = measure(name, scenario);
  if (row !== undefined) rows.push(row);
}

const reference = (rows[0] as Row).ns;
console.log("| Scenario | ns / exec | x reference | bytes / exec | executions |");
console.log("| --- | ---: | ---: | ---: | ---: |");
for (const row of rows) {
  console.log(
    `| ${row.name} | ${row.ns.toFixed(1)} | ${(row.ns / reference).toFixed(1)} | ${row.bytes.toFixed(0)} | ${row.executions} |`,
  );
}

if (blackBox === Symbol.for("never")) console.log(blackBox);

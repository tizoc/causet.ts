// What one report costs: building it, and building and accepting it; the
// Rust port's benches/accept.rs and the OCaml port's bench/reporting.ml,
// scenario for scenario. Run with `node bench/accept.ts`. Each scenario
// runs several rounds and reports the fastest round's time per report, and
// the bytes allocated per report, read off the heap over a shorter run in
// which no collection happens (the script restarts Node with a young
// generation large enough for that, and `--expose-gc`).
//
// - `build`: an error report with a dedupe key, dropped at once.
// - `kept`: the same report accepted by a default pipeline with dedupe off;
//   the rate limit's window is 0, so every report is kept.
// - `deduplicated`: the same report, repeated, accepted by a default
//   pipeline: all but the first are dropped as repeats.
// - `aggregated`: a metric report whose policy samples none of them
//   (`sampleRate` 0) and aggregates `took_ms` grouped by `ok`, with the
//   default window (30 s) and reservoir (128 samples); the rate limit's
//   window is 0, so every report reaches sampling.
//
// Time advances 1 ms per report. `CAUSET_BENCH=<text>` runs only the
// scenarios whose name contains it, `CAUSET_BENCH_ROUNDS=<n>` sets the
// rounds and `CAUSET_BENCH_REPORTS=<n>` the reports per round.

import { spawnSync } from "node:child_process";
import { getHeapStatistics } from "node:v8";
import {
  type Config,
  defaultAggregate,
  defaultConfig,
  makeReport,
  PayloadBuilder,
  Pipeline,
  type Report,
} from "../src/index.ts";

const FLAGS = ["--expose-gc", "--min-semi-space-size=64", "--max-semi-space-size=64"];
const collect = (globalThis as { gc?: () => void }).gc;
if (collect === undefined) {
  const r = spawnSync(process.execPath, [...FLAGS, ...process.argv.slice(1)], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
const gc: () => void = collect ?? (() => {});

const source = "p2p_rpc";

function errorReport(): Report {
  const { payload, dedupeKey } = PayloadBuilder.create("rpc_failed")
    .string("peer", "12D3KooWQk")
    .string("method", "get_block")
    .uint("code", 503)
    .uint("took_ms", 120)
    .finishWithDedupeKey("rpc_failed:get_block");
  return makeReport("error", source, payload, dedupeKey);
}

function metricReport(i: number): Report {
  const payload = PayloadBuilder.create("rpc")
    .string("method", "get_block")
    .uint("took_ms", 80 + ((i * 37) % 400))
    .bool("ok", i % 7 !== 0)
    .finish();
  return makeReport("metric", source, payload);
}

const noRateLimit = { ...defaultConfig.rateLimit, windowMs: 0 };

const keptConfig: Config = {
  ...defaultConfig,
  dedupe: { ...defaultConfig.dedupe, enabled: false },
  rateLimit: noRateLimit,
};

const aggregatedConfig: Config = {
  ...defaultConfig,
  rateLimit: noRateLimit,
  metrics: [
    {
      source,
      event: "rpc",
      sampleRate: 0,
      aggregate: { ...defaultAggregate, windowMs: 30_000, fields: ["took_ms"], groupBy: ["ok"] },
    },
  ],
};

function env(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

const rounds = env("CAUSET_BENCH_ROUNDS", 7);
const reports = env("CAUSET_BENCH_REPORTS", 1_000_000);
const filter = process.env.CAUSET_BENCH ?? "";

// Keeps every result reachable, so the compiler cannot drop the work.
let sink: unknown;

// The fastest of `rounds` rounds of `reports` calls of `step`, in
// nanoseconds per call, and the bytes one call allocates.
function measure(step: (i: number) => unknown): { ns: number; bytes: number } {
  const warmup = Math.min(reports, 10_000);
  for (let i = 0; i < warmup; i++) sink = step(i);
  let next = warmup;
  let best = Number.POSITIVE_INFINITY;
  for (let r = 0; r < rounds; r++) {
    const start = process.hrtime.bigint();
    for (let i = next; i < next + reports; i++) sink = step(i);
    const ns = Number(process.hrtime.bigint() - start) / reports;
    next += reports;
    if (ns < best) best = ns;
  }
  // A run short enough to fit the young generation, so the heap's growth
  // is what it allocated; the smallest of a few, in case one collected.
  const sample = 20_000;
  let bytes = Number.POSITIVE_INFINITY;
  for (let r = 0; r < 3; r++) {
    gc();
    const before = getHeapStatistics().used_heap_size;
    for (let i = next; i < next + sample; i++) sink = step(i);
    const grown = (getHeapStatistics().used_heap_size - before) / sample;
    next += sample;
    if (grown >= 0 && grown < bytes) bytes = grown;
  }
  return { ns: best, bytes };
}

function run(name: string, scenario: () => { ns: number; bytes: number }): void {
  if (!name.includes(filter)) return;
  const { ns, bytes } = scenario();
  console.log(
    `${name.padEnd(14)} ${ns.toFixed(1).padStart(8)} ns/report ${bytes.toFixed(0).padStart(6)} bytes/report`,
  );
}

run("build", () => measure(() => errorReport()));

run("kept", () => {
  const p = new Pipeline(keptConfig);
  const r = measure((i) => p.acceptReport(i, errorReport()));
  if (p.stats.accepted !== p.stats.total()) throw new Error("kept: a report was dropped");
  return r;
});

run("deduplicated", () => {
  const p = new Pipeline(defaultConfig);
  const r = measure((i) => p.acceptReport(i, errorReport()));
  const s = p.stats;
  if (s.accepted !== 1 || s.droppedDeduped + 1 !== s.total()) {
    throw new Error("deduplicated: more than one report was kept");
  }
  return r;
});

run("aggregated", () => {
  const p = new Pipeline(aggregatedConfig);
  const r = measure((i) => p.acceptReport(i, metricReport(i)));
  const s = p.stats;
  if (s.accepted + s.droppedSampled !== s.total()) throw new Error("aggregated: miscounted");
  return r;
});

if (sink === Symbol.for("never")) console.log(sink);

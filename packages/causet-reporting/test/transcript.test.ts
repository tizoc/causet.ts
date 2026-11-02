// The Rust port's transcript: the same 3,000 reports, made by the same
// generator, give the same records, aggregates and counts, line for line,
// as in the Rust and OCaml ports; all three flush aggregates in source and
// event order. The transcript is written by the Rust port's
// tests/pipeline_transcript.rs (CAUSET_WRITE_TRANSCRIPT=1) and copied here.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  type Config,
  defaultConfig,
  makeReport,
  PayloadBuilder,
  Pipeline,
  type Report,
  type ReportKind,
  type ReportRecord,
  recordToJson,
  Value,
} from "../src/index.ts";

// The ports' shared generator: a 64-bit LCG, read from its top 31 bits.
let state = 7n;
function next(): number {
  state = BigInt.asUintN(64, state * 6364136223846793005n + 1442695040888963407n);
  return Number(state >> 33n);
}
const below = (n: number) => next() % n;
const pick = <T>(xs: readonly T[]): T => xs[below(xs.length)] as T;

const kinds: readonly ReportKind[] = ["error", "metric", "event", "healthcheck"];
const sources = ["net", "disk", "pipeline-ish"];
const events = ["latency", "drop", "boot", "tick"];
const peers = ["a", "b", "c", "d", 'e"q\\\n'];
const floats = [0.1, 2.0, -3.5, 1e21, 1e-7, 123.456, 0.0, -0.0, 1.0 / 3.0, Infinity];

function generated(): Report {
  const kind = pick(kinds);
  const source = pick(sources);
  const b = PayloadBuilder.create(pick(events));
  if (below(2) === 0) b.uint("value", below(20));
  if (below(3) === 0) b.int("size", -below(5));
  if (below(3) === 0) b.float("ratio", pick(floats));
  if (below(2) === 0) b.string("peer", pick(peers));
  if (below(3) === 0) b.bool("ok", below(2) === 0);
  if (below(4) === 0) b.string("reason", pick(["full", "slow"]));
  if (below(4) === 0) {
    const n = below(3);
    b.section("detail", (s) => {
      s.uint("n", n);
      if (n === 2) s.section("inner", (i) => i.bool("deep", true));
    });
  }
  if (below(5) === 0) {
    const k = below(4);
    b.arrayValues(
      "list",
      Array.from({ length: k }, (_, i) => Value.uint(i * 3)),
    );
  }
  if (below(6) === 0) {
    const k = below(3);
    b.arrayObjects(
      "items",
      Array.from({ length: k }, (_, i) => i),
      (o, i) => o.uint("i", i),
    );
  }
  if (below(5) === 0) {
    const { payload, dedupeKey } = b.finishWithDedupeKey(pick(["k1", "k2"]));
    return makeReport(kind, source, payload, dedupeKey);
  }
  return makeReport(kind, source, b.finish());
}

const line = (tag: string, r: ReportRecord | undefined) =>
  r === undefined ? `${tag} -` : `${tag} ${recordToJson({ ...r, runId: undefined })}`;

const transcriptConfig: Config = {
  ...defaultConfig,
  dedupe: {
    enabled: true,
    windowMs: 50,
    maxEntries: 8,
    error: true,
    metric: true,
    event: false,
    healthcheck: true,
  },
  rateLimit: { windowMs: 100, maxPerWindow: 12 },
  sampling: { error: 0.7, metric: 0.3, event: 0.5, healthcheck: 1.0 },
  metrics: [
    {
      source: "net",
      event: "latency",
      sampleRate: 0.25,
      aggregate: {
        windowMs: 200,
        fields: ["value", "size", "ratio"],
        groupBy: ["peer", "ok"],
        maxGroups: 3,
        samples: 4,
      },
    },
    {
      source: "disk",
      event: "drop",
      aggregate: {
        windowMs: 100,
        fields: [],
        groupBy: ["reason", "detail"],
        maxGroups: 8,
        samples: 0,
      },
    },
    { source: "disk", event: "tick", sampleRate: 0.9 },
  ],
};

test("the Rust transcript is reproduced", () => {
  state = 7n;
  const p = new Pipeline(transcriptConfig);
  const ours: string[] = [];
  let now = 0;
  for (let step = 0; step < 3000; step++) {
    now += below(8);
    const o = p.acceptReport(now, generated());
    ours.push(line("R", o.record));
    if (o.aggregate !== undefined) ours.push(line("A", o.aggregate));
    if (step % 97 === 0) {
      for (const r of p.flushAggregates(now)) ours.push(line("F", p.acceptAggregateReport(now, r)));
    }
  }
  const s = p.stats;
  ours.push(
    `S ${s.accepted} ${s.droppedDisabled} ${s.droppedRateLimited} ${s.droppedDeduped} ${s.droppedSampled} ${s.droppedInvalid}`,
  );
  const rust = readFileSync(new URL("./pipeline_transcript.txt", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l !== "");
  assert.equal(ours.length, rust.length, "lines");
  for (let i = 0; i < rust.length; i++) assert.equal(ours[i], rust[i], `line ${i + 1}`);
});

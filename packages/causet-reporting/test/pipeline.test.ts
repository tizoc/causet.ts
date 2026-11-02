// The pipeline: the Rust port's pipeline_tests.rs and
// review_reporting_edges.rs, as the OCaml port runs them.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AcceptOutcome,
  type Config,
  defaultConfig,
  findField,
  findSection,
  type MetricAggregateConfig,
  makeReport,
  type Payload,
  PayloadBuilder,
  Pipeline,
  type Report,
  type ReportKind,
  samplingThreshold,
  Value,
} from "../src/index.ts";

const source = "test";
const report = (kind: ReportKind, payload: Payload, dedupeKey?: string): Report =>
  makeReport(kind, source, payload, dedupeKey);
const msg = (kind: ReportKind) =>
  report(kind, PayloadBuilder.empty().string("msg", "test").finish());
const metric = (event: string, value: number) =>
  report("metric", PayloadBuilder.create(event).uint("value", value).finish());
const kept = (o: AcceptOutcome) => o.record !== undefined;

const configEnabled: Config = {
  ...defaultConfig,
  dedupe: {
    enabled: true,
    windowMs: 0,
    maxEntries: 1024,
    error: true,
    metric: true,
    event: true,
    healthcheck: true,
  },
  sampling: { error: 1, metric: 1, event: 1, healthcheck: 1 },
};

test("dedupe drops a duplicate within the window", () => {
  const p = new Pipeline({
    ...configEnabled,
    dedupe: { ...configEnabled.dedupe, windowMs: 10, maxEntries: 16 },
  });
  assert.equal(kept(p.acceptReport(0, msg("metric"))), true, "first");
  assert.equal(kept(p.acceptReport(5, msg("metric"))), false, "repeat");
  assert.equal(kept(p.acceptReport(20, msg("metric"))), true, "after the window");
});

test("the rate limit drops after max per window", () => {
  const p = new Pipeline({ ...configEnabled, rateLimit: { windowMs: 100, maxPerWindow: 1 } });
  assert.equal(kept(p.acceptReport(0, msg("metric"))), true, "first");
  assert.equal(kept(p.acceptReport(10, msg("metric"))), false, "second");
  assert.equal(kept(p.acceptReport(200, msg("metric"))), true, "after the window");
});

test("sampling respects the rate", () => {
  const base: Config = {
    ...configEnabled,
    dedupe: { ...configEnabled.dedupe, error: false },
    rateLimit: { windowMs: 1_000, maxPerWindow: 10 },
  };
  const p = new Pipeline({ ...base, sampling: { ...base.sampling, error: 0 } });
  assert.equal(kept(p.acceptReport(0, msg("error"))), false, "rate 0 drops");
  assert.equal(kept(new Pipeline(base).acceptReport(0, msg("error"))), true, "rate 1 keeps");
});

const latencyPolicy = (rate: number, aggregate?: MetricAggregateConfig): Config => ({
  ...configEnabled,
  rateLimit: { windowMs: 1_000, maxPerWindow: 10 },
  sampling: { ...configEnabled.sampling, metric: 0 },
  metrics: [{ source, event: "latency", sampleRate: rate, aggregate }],
});

test("a metric policy overrides sampling", () => {
  const p = new Pipeline(latencyPolicy(1));
  assert.equal(kept(p.acceptReport(0, metric("latency", 10))), true);
});

const valueAggregate: MetricAggregateConfig = {
  windowMs: 10,
  fields: ["value"],
  groupBy: [],
  maxGroups: 64,
  samples: 4,
};

function section(payload: Payload, ...path: string[]): Payload {
  let p = payload;
  for (const k of path) {
    const s = findSection(p, k);
    assert.ok(s, `no section ${k}`);
    p = s;
  }
  return p;
}

const countOf = (payload: Payload, ...path: string[]) =>
  findField(section(payload, ...path), "count");

test("a metric aggregate emits a summary", () => {
  const p = new Pipeline(latencyPolicy(0, valueAggregate));
  let o = p.acceptReport(0, metric("latency", 10));
  assert.equal(kept(o), false);
  assert.equal(o.aggregate, undefined);
  o = p.acceptReport(5, metric("latency", 10));
  assert.equal(o.aggregate, undefined);
  o = p.acceptReport(12, metric("latency", 10));
  assert.equal(kept(o), false);
  assert.ok(o.aggregate, "expected an aggregate");
  const payload = o.aggregate.report.payload;
  assert.deepEqual(findField(payload, "event"), Value.string("metric_aggregate"));
  assert.deepEqual(findField(section(payload, "metric"), "source"), Value.string("test"));
  assert.deepEqual(findField(section(payload, "metric"), "event"), Value.string("latency"));
  assert.deepEqual(countOf(payload, "fields", "value"), Value.uint(2));
});

test("a metric aggregate flushes on timeout", () => {
  const p = new Pipeline(latencyPolicy(0, valueAggregate));
  p.acceptReport(0, metric("latency", 10));
  p.acceptReport(5, metric("latency", 10));
  const flushed = p.flushAggregates(12);
  assert.equal(flushed.length, 1);
  assert.deepEqual(countOf((flushed[0] as Report).payload, "fields", "value"), Value.uint(2));
  assert.equal(p.flushAggregates(25).length, 0, "nothing after");
});

test("a metric aggregate groups by reason", () => {
  const p = new Pipeline({
    ...latencyPolicy(0),
    metrics: [
      {
        source: "block_producer",
        event: "won_slot_discarded",
        sampleRate: 0,
        aggregate: { ...valueAggregate, fields: [], groupBy: ["reason"], maxGroups: 8, samples: 0 },
      },
    ],
  });
  const r = (reason: string) =>
    makeReport(
      "metric",
      "block_producer",
      PayloadBuilder.create("won_slot_discarded").string("reason", reason).finish(),
    );
  assert.equal(p.acceptReport(0, r("BestTipSuperior")).aggregate, undefined);
  assert.equal(p.acceptReport(5, r("BestTipSuperior")).aggregate, undefined);
  const a = p.acceptReport(12, r("Timeout")).aggregate;
  assert.ok(a, "expected an aggregate");
  const reason = section(a.report.payload, "groups", "reason");
  assert.deepEqual(findField(reason, "BestTipSuperior"), Value.uint(2), "counted");
  assert.equal(findField(reason, "Timeout"), undefined, "next window");
});

// The aggregate's percentiles are nearest-rank: the ceil(p * n)-th smallest
// sample. Of 120, 80, 95 and 300 that is 95 for p50 and 300 for p95.
test("a metric aggregate's percentiles are nearest-rank", () => {
  const p = new Pipeline({
    ...configEnabled,
    metrics: [
      {
        source: "rpc",
        event: "call",
        sampleRate: 0,
        aggregate: {
          windowMs: 10,
          fields: ["took_ms"],
          groupBy: ["ok"],
          maxGroups: 8,
          samples: 128,
        },
      },
    ],
  });
  [120, 80, 95, 300].forEach((tookMs, i) => {
    const r = makeReport(
      "metric",
      "rpc",
      PayloadBuilder.create("call")
        .uint("took_ms", tookMs)
        .bool("ok", i !== 1)
        .finish(),
    );
    const o = p.acceptReport(i, r);
    assert.ok(o.record === undefined && o.aggregate === undefined, "dropped, no aggregate");
  });
  const flushed = p.flushAggregates(10);
  assert.equal(flushed.length, 1);
  const payload = (flushed[0] as Report).payload;
  const tookMs = section(payload, "fields", "took_ms");
  assert.deepEqual(findField(tookMs, "min"), Value.float(80));
  assert.deepEqual(findField(tookMs, "max"), Value.float(300));
  assert.deepEqual(findField(tookMs, "p50"), Value.float(95));
  assert.deepEqual(findField(tookMs, "p95"), Value.float(300));
  const ok = section(payload, "groups", "ok");
  assert.deepEqual(findField(ok, "true"), Value.uint(3));
  assert.deepEqual(findField(ok, "false"), Value.uint(1));
});

// A NaN sample sorts after every number, as in the other ports: of 120,
// NaN, 80 and 300, p50 is 120 and p95 the NaN. Min and max skip it.
test("a metric aggregate sorts a NaN last", () => {
  const p = new Pipeline({
    ...configEnabled,
    dedupe: { ...configEnabled.dedupe, enabled: false },
    metrics: [
      {
        source: "rpc",
        event: "call",
        sampleRate: 0,
        aggregate: { windowMs: 10, fields: ["took_ms"], groupBy: [], maxGroups: 8, samples: 128 },
      },
    ],
  });
  [120, Number.NaN, 80, 300].forEach((tookMs, i) => {
    p.acceptReport(
      i,
      makeReport("metric", "rpc", PayloadBuilder.create("call").float("took_ms", tookMs).finish()),
    );
  });
  const flushed = p.flushAggregates(10);
  const tookMs = section((flushed[0] as Report).payload, "fields", "took_ms");
  assert.deepEqual(findField(tookMs, "min"), Value.float(80));
  assert.deepEqual(findField(tookMs, "max"), Value.float(300));
  assert.deepEqual(findField(tookMs, "p50"), Value.float(120));
  assert.deepEqual(findField(tookMs, "p95"), Value.float(Number.NaN));
});

// The rate is used at f32 precision, as in the Rust port: these are the
// bounds Rust computes.
test("sampling bounds are Rust's", () => {
  assert.deepEqual(
    [0.7, 0.3, 0.1, 0.9, 0.123456789, 1e-10, 0.999999, 0.5].map((r) =>
      samplingThreshold(r).toString(),
    ),
    [
      "12912720631694360576",
      "5534023442015191040",
      "1844674434858745856",
      "16602069226533945344",
      "2277375828536852480",
      "1844674432",
      "18446725382011879424",
      "9223372036854775808",
    ],
  );
});

test("a disabled pipeline drops everything and flushes nothing", () => {
  const p = new Pipeline(latencyPolicy(1, valueAggregate));
  p.acceptReport(0, metric("latency", 1));
  p.setConfig({ ...p.config, enabled: false });
  assert.equal(p.isEnabled(), false);
  assert.equal(kept(p.acceptReport(1, metric("latency", 2))), false);
  assert.deepEqual(p.flushAggregates(100), []);
  assert.equal(p.stats.droppedDisabled, 1);
  assert.equal(p.stats.accepted, 1);
});

test("only the first record carries the run ID", () => {
  const p = new Pipeline(configEnabled);
  const first = p.acceptReport(0, msg("event")).record;
  const second = p.acceptReport(1, msg("healthcheck")).record;
  assert.equal(first?.runId, p.runId);
  assert.match(p.runId, /^[0-9A-Za-z]{10,12}$/);
  assert.equal(second?.runId, undefined);
  assert.deepEqual([first?.id, second?.id], [1, 2]);
});

// ---------------------------------------------------------------------------
// review_reporting_edges.rs

const error = (payload: Payload) => report("error", payload);

test("nested and sibling objects hash apart", () => {
  const siblings = PayloadBuilder.create("shape")
    .section("x", (x) => x.uint("value", 1))
    .section("y", (y) => y.uint("value", 2))
    .finish();
  const nested = PayloadBuilder.create("shape")
    .section("x", (x) => x.uint("value", 1).section("y", (y) => y.uint("value", 2)))
    .finish();
  const p = new Pipeline();
  assert.equal(kept(p.acceptReport(100, error(siblings))), true, "first");
  assert.equal(kept(p.acceptReport(101, error(nested))), true, "distinct content kept");
});

test("repeats in one millisecond keep the dedupe entry", () => {
  const p = new Pipeline({ ...defaultConfig, dedupe: { ...defaultConfig.dedupe, maxEntries: 2 } });
  const accepted = Array.from({ length: 4 }, () =>
    kept(p.acceptReport(100, error(PayloadBuilder.create("same").finish()))),
  );
  assert.deepEqual(accepted, [true, false, false, false]);
});

test("a source containing the separator does not collide", () => {
  const r = (src: string, key: string) =>
    makeReport("error", src, PayloadBuilder.create("e").finish(), key);
  const p = new Pipeline();
  assert.equal(kept(p.acceptReport(100, r("a", "x|e|y"))), true, "first");
  assert.equal(kept(p.acceptReport(101, r("a|e|x", "y"))), true, "different source and key");
});

// Strings hash as their UTF-8 bytes: a non-ASCII payload dedupes like any
// other, and differs from its neighbours.
test("non-ASCII strings dedupe by their content", () => {
  const r = (s: string) => error(PayloadBuilder.create("e").string("s", s).finish());
  const p = new Pipeline();
  assert.equal(kept(p.acceptReport(0, r("é😀"))), true);
  assert.equal(kept(p.acceptReport(1, r("é😀"))), false);
  assert.equal(kept(p.acceptReport(2, r("é😁"))), true);
  assert.equal(kept(p.acceptReport(3, r("\ud800"))), true);
});

test("a uint hashes the same as a number or a bigint", () => {
  const r = (n: number | bigint) => error(PayloadBuilder.create("e").uint("n", n).finish());
  const p = new Pipeline();
  assert.equal(kept(p.acceptReport(0, r(5))), true);
  assert.equal(kept(p.acceptReport(1, r(5n))), false);
  const q = new Pipeline();
  assert.equal(
    kept(q.acceptReport(0, error(PayloadBuilder.create("e").int("n", -3).finish()))),
    true,
  );
  assert.equal(
    kept(q.acceptReport(1, error(PayloadBuilder.create("e").int("n", -3n).finish()))),
    false,
  );
});

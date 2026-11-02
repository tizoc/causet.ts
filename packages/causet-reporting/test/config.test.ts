// Reading the configuration from JSON, as serde reads the Rust port's.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Config, parseConfig } from "../src/index.ts";

function parsed(text: string): Config {
  const r = parseConfig(text);
  if (!r.ok) assert.fail(r.error);
  return r.config;
}

test("an empty object is the default configuration", () => {
  const c = parsed("{}");
  assert.equal(c.enabled, true);
  assert.equal(c.rateLimit.maxPerWindow, 300);
  assert.equal(c.dedupe.enabled, true);
  assert.equal(c.dump.filename, "reports.jsonl");
  assert.equal(c.dump.maxFileSizeBytes, 10 * 1024 * 1024);
  assert.equal(c.sampling.metric, 0.1);
});

test("a JSON configuration reads its sections", () => {
  const c = parsed(`{"sampling":{"metric":0.5},"dedupe":{"window_ms":7},
     "metrics":{"policies":[{"source":"net","event":"rtt","aggregate":{"fields":["ms"]}}]},
     "rate_limit":null,"unknown":1}`);
  assert.equal(c.sampling.metric, 0.5);
  assert.equal(c.sampling.error, 1.0);
  // As in the Rust port: a dedupe section without `enabled` is off.
  assert.equal(c.dedupe.enabled, false);
  assert.equal(c.dedupe.windowMs, 7);
  assert.equal(c.dedupe.maxEntries, 1024);
  assert.equal(c.rateLimit.windowMs, 60_000);
  assert.equal(c.metrics.length, 1);
  const [p] = c.metrics;
  assert.equal(p?.source, "net");
  assert.equal(p?.event, "rtt");
  assert.equal(p?.sampleRate, undefined);
  assert.deepEqual(p?.aggregate?.fields, ["ms"]);
  assert.deepEqual(p?.aggregate?.groupBy, []);
  assert.equal(p?.aggregate?.samples, 128);
});

test("a bad value is refused", () => {
  for (const text of [
    '{"rate_limit":{"window_ms":-1}}',
    '{"rate_limit":{"window_ms":1.5}}',
    '{"enabled":1}',
    '{"sampling":{"error":"1"}}',
    '{"metrics":{"policies":[{"source":"a"}]}}',
    '{"metrics":{"policies":{}}}',
    '{"dump":[]}',
    "[]",
    "{",
  ]) {
    assert.equal(parseConfig(text).ok, false, text);
  }
});

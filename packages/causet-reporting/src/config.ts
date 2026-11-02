// What the pipeline and the file dump read. Every section has defaults, so
// an empty JSON object is a valid configuration. Delivery and the
// application's own checks are the application's.

import type { ReportKind } from "./report.ts";

/**
 * The version of the envelope an application puts delivered records in.
 * Nothing here reads it.
 */
export const ENVELOPE_VERSION = 1;

/** JSON lines written by a `FileDump`, rotated by size. */
export interface DumpConfig {
  /** Default true. */
  readonly enabled: boolean;
  /** Created on the first write. Empty, the default, turns the dump off. */
  readonly dir: string;
  /**
   * Appended to; a rotated file gets `-<timestamp_ms>` before its
   * extension. Default `reports.jsonl`.
   */
  readonly filename: string;
  /** Rotates before the next write past it; 0 never. Default 10 MiB. */
  readonly maxFileSizeBytes: number;
}

/** At most `maxPerWindow` reports per source in any `windowMs`. */
export interface RateLimitConfig {
  /** Default 60 seconds. */
  readonly windowMs: number;
  /** Default 300. */
  readonly maxPerWindow: number;
}

/**
 * The share of reports kept, per kind, decided by the report's hash so the
 * same report is always kept or always dropped. Rates are clamped to
 * `0..1` and, as in the other ports, used at `f32` precision.
 */
export interface SamplingConfig {
  /** Default 1. */
  readonly error: number;
  /** Default 0.1. */
  readonly metric: number;
  /** Default 1. */
  readonly event: number;
  /** Default 1. */
  readonly healthcheck: number;
}

/** Drops a report seen within `windowMs`, for the kinds switched on. */
export interface DedupeConfig {
  /**
   * The default turns it on; a JSON `dedupe` section without it leaves it
   * off, as in the Rust port.
   */
  readonly enabled: boolean;
  /**
   * How long after its last sighting a report counts as a repeat; every
   * sighting starts it again. Default 5 seconds.
   */
  readonly windowMs: number;
  /** Most sightings remembered, the oldest forgotten first. Default 1024. */
  readonly maxEntries: number;
  /** Default true. */
  readonly error: boolean;
  /** Default false. */
  readonly metric: boolean;
  /** Default false. */
  readonly event: boolean;
  /** Default false. */
  readonly healthcheck: boolean;
}

/**
 * Aggregates the numeric `fields` (count, min, max, average, p50, p95 and a
 * reservoir of samples) and counts the values of the `groupBy` fields over
 * `windowMs`, reported as one `metric_aggregate` report from
 * `PIPELINE_SOURCE`.
 */
export interface MetricAggregateConfig {
  /** From the first report a window holds. Default 30 seconds. */
  readonly windowMs: number;
  /** Default none. */
  readonly fields: readonly string[];
  /** Default none. */
  readonly groupBy: readonly string[];
  /** Distinct values counted per field in a window. Default 64. */
  readonly maxGroups: number;
  /**
   * Each field's reservoir, which p50 and p95 are read from by nearest rank
   * (the ceil(p * n)-th smallest of the n samples); 0 keeps none.
   * Default 128.
   */
  readonly samples: number;
}

/**
 * Sampling and aggregation for the metric and event reports of one source
 * whose payload's `event` is `event`. A later policy for the same pair
 * replaces an earlier one.
 */
export interface MetricPolicy {
  readonly source: string;
  readonly event: string;
  /** Replaces the kind's rate. */
  readonly sampleRate?: number | undefined;
  /** Sees each report before dedupe, rate limits and sampling. */
  readonly aggregate?: MetricAggregateConfig | undefined;
}

/** The whole configuration. */
export interface Config {
  /**
   * When false, the pipeline drops every report and flushes no aggregates.
   * Default true.
   */
  readonly enabled: boolean;
  readonly dump: DumpConfig;
  readonly rateLimit: RateLimitConfig;
  readonly sampling: SamplingConfig;
  /** In JSON, `metrics.policies`. */
  readonly metrics: readonly MetricPolicy[];
  readonly dedupe: DedupeConfig;
}

/** The defaults of a metric policy's aggregation. */
export const defaultAggregate: MetricAggregateConfig = Object.freeze({
  windowMs: 30_000,
  fields: Object.freeze([]),
  groupBy: Object.freeze([]),
  maxGroups: 64,
  samples: 128,
});

/** The default configuration; each section is its section's defaults. */
export const defaultConfig: Config = Object.freeze({
  enabled: true,
  dump: Object.freeze({
    enabled: true,
    dir: "",
    filename: "reports.jsonl",
    maxFileSizeBytes: 10 * 1024 * 1024,
  }),
  rateLimit: Object.freeze({ windowMs: 60_000, maxPerWindow: 300 }),
  sampling: Object.freeze({ error: 1.0, metric: 0.1, event: 1.0, healthcheck: 1.0 }),
  metrics: Object.freeze([]),
  dedupe: Object.freeze({
    enabled: true,
    windowMs: 5_000,
    maxEntries: 1_024,
    error: true,
    metric: false,
    event: false,
    healthcheck: false,
  }),
});

/** The configured rate for `kind`, as configured (not yet clamped). */
export function samplingRateFor(sampling: SamplingConfig, kind: ReportKind): number {
  switch (kind) {
    case "error":
      return sampling.error;
    case "metric":
      return sampling.metric;
    case "event":
      return sampling.event;
    case "healthcheck":
      return sampling.healthcheck;
  }
}

/** Whether dedupe applies to `kind`. */
export function dedupeApplies(dedupe: DedupeConfig, kind: ReportKind): boolean {
  if (!dedupe.enabled) return false;
  switch (kind) {
    case "error":
      return dedupe.error;
    case "metric":
      return dedupe.metric;
    case "event":
      return dedupe.event;
    case "healthcheck":
      return dedupe.healthcheck;
  }
}

// ---------------------------------------------------------------------------
// Reading JSON, as serde reads the Rust port's and of_json the OCaml port's:
// absent fields (and nulls) take their defaults, unknown ones are ignored.

/** A configuration read from JSON, or why it could not be. */
export type ConfigResult =
  | { readonly ok: true; readonly config: Config }
  | { readonly ok: false; readonly error: string };

class Invalid extends Error {}

type Json = unknown;

function isObject(j: Json): j is { readonly [key: string]: Json } {
  return typeof j === "object" && j !== null && !Array.isArray(j);
}

function member(key: string, j: Json): Json {
  if (j === null) return undefined;
  if (!isObject(j)) throw new Invalid(`expected an object around ${key}`);
  return Object.hasOwn(j, key) ? j[key] : undefined;
}

function get<T>(key: string, fallback: T, read: (key: string, v: Json) => T, j: Json): T {
  const v = member(key, j);
  return v === undefined || v === null ? fallback : read(key, v);
}

function bool(key: string, v: Json): boolean {
  if (typeof v !== "boolean") throw new Invalid(`${key}: expected a boolean`);
  return v;
}

function string(key: string, v: Json): string {
  if (typeof v !== "string") throw new Invalid(`${key}: expected a string`);
  return v;
}

function uint(key: string, v: Json): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
    throw new Invalid(`${key}: expected a non-negative integer`);
  }
  return v;
}

function number(key: string, v: Json): number {
  if (typeof v !== "number") throw new Invalid(`${key}: expected a number`);
  return v;
}

function strings(key: string, v: Json): readonly string[] {
  if (!Array.isArray(v)) throw new Invalid(`${key}: expected a list of strings`);
  return v.map((s: Json) => string(key, s));
}

function dump(_: string, j: Json): DumpConfig {
  const d = defaultConfig.dump;
  return {
    enabled: get("enabled", d.enabled, bool, j),
    dir: get("dir", d.dir, string, j),
    filename: get("filename", d.filename, string, j),
    maxFileSizeBytes: get("max_file_size_bytes", d.maxFileSizeBytes, uint, j),
  };
}

function rateLimit(_: string, j: Json): RateLimitConfig {
  const d = defaultConfig.rateLimit;
  return {
    windowMs: get("window_ms", d.windowMs, uint, j),
    maxPerWindow: get("max_per_window", d.maxPerWindow, uint, j),
  };
}

function sampling(_: string, j: Json): SamplingConfig {
  const d = defaultConfig.sampling;
  return {
    error: get("error", d.error, number, j),
    metric: get("metric", d.metric, number, j),
    event: get("event", d.event, number, j),
    healthcheck: get("healthcheck", d.healthcheck, number, j),
  };
}

function dedupe(_: string, j: Json): DedupeConfig {
  const d = defaultConfig.dedupe;
  return {
    // A section that leaves it out is off, as serde's `#[serde(default)]`
    // makes it in the Rust port.
    enabled: get("enabled", false, bool, j),
    windowMs: get("window_ms", d.windowMs, uint, j),
    maxEntries: get("max_entries", d.maxEntries, uint, j),
    error: get("error", d.error, bool, j),
    metric: get("metric", d.metric, bool, j),
    event: get("event", d.event, bool, j),
    healthcheck: get("healthcheck", d.healthcheck, bool, j),
  };
}

function aggregate(_: string, j: Json): MetricAggregateConfig {
  const d = defaultAggregate;
  return {
    windowMs: get("window_ms", d.windowMs, uint, j),
    fields: get("fields", d.fields, strings, j),
    groupBy: get("group_by", d.groupBy, strings, j),
    maxGroups: get("max_groups", d.maxGroups, uint, j),
    samples: get("samples", d.samples, uint, j),
  };
}

function required<T>(key: string, read: (key: string, v: Json) => T, j: Json): T {
  const v = member(key, j);
  if (v === undefined) throw new Invalid(`missing field ${key}`);
  return read(key, v);
}

function policy(j: Json): MetricPolicy {
  return {
    source: required("source", string, j),
    event: required("event", string, j),
    sampleRate: get<number | undefined>("sample_rate", undefined, number, j),
    aggregate: get<MetricAggregateConfig | undefined>("aggregate", undefined, aggregate, j),
  };
}

function policies(_: string, j: Json): readonly MetricPolicy[] {
  return get(
    "policies",
    [],
    (key, v) => {
      if (!Array.isArray(v)) throw new Invalid(`${key}: expected a list`);
      return v.map(policy);
    },
    j,
  );
}

/**
 * A configuration from parsed JSON, as serde reads the Rust port's: absent
 * fields and nulls take their defaults, unknown ones are ignored, and a
 * value of the wrong type is an error.
 */
export function configFromJson(json: unknown): ConfigResult {
  try {
    const d = defaultConfig;
    const config: Config = {
      enabled: get("enabled", d.enabled, bool, json),
      dump: get("dump", d.dump, dump, json),
      rateLimit: get("rate_limit", d.rateLimit, rateLimit, json),
      sampling: get("sampling", d.sampling, sampling, json),
      metrics: get("metrics", d.metrics, policies, json),
      dedupe: get("dedupe", d.dedupe, dedupe, json),
    };
    return { ok: true, config };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, error: e.message };
    throw e;
  }
}

/** A configuration from JSON text; see `configFromJson`. */
export function parseConfig(text: string): ConfigResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  return configFromJson(json);
}

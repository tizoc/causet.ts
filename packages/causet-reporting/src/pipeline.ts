// The pipeline that turns reports into records: dedupe, rate limits,
// sampling and metric aggregation. Which reports it keeps, and which samples
// a reservoir holds, are decided by BLAKE3 hashes of the reports, as in the
// other ports, so all three keep the same ones. It knows nothing of the
// state machine: an application wires it in as a Service.

import { Blake3 } from "./blake3.ts";
import {
  type Config,
  dedupeApplies,
  defaultConfig,
  type MetricAggregateConfig,
  type MetricPolicy,
  samplingRateFor,
} from "./config.ts";
import {
  eventOf,
  findField,
  type Item,
  type Payload,
  PayloadBuilder,
  Value,
  valueToNumber,
  valueToText,
} from "./payload.ts";
import {
  type AcceptOutcome,
  AcceptStats,
  makeReport,
  PIPELINE_SOURCE,
  type Report,
  type ReportKind,
  type ReportRecord,
} from "./report.ts";
import { compareUtf8, utf8Length } from "./utf8.ts";

const TWO_32 = 0x1_0000_0000;

const saturatingSub = (a: number, b: number): number => (a > b ? a - b : 0);
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

// ---------------------------------------------------------------------------
// Sampling bounds

// The bound a hash's first eight bytes, read as an unsigned little-endian
// 64-bit integer, must not pass to be kept at `rate`, strictly between 0
// and 1: computed in f32, as the Rust port does, and floored. It is a float
// below 2^64 whose value is exact, so it splits into two exact 32-bit
// halves with no bigint.
function thresholdFloat(rate: number): number {
  const t = Math.floor(Math.fround(Math.fround(rate) * Math.fround(2 ** 64)));
  return Number.isNaN(t) || t < 0 ? 0 : t;
}

/**
 * The bound, an unsigned 64-bit integer, that a report's hash must not pass
 * to be kept at `rate`, strictly between 0 and 1. Computed in `f32`, as in
 * the Rust port.
 */
export function samplingThreshold(rate: number): bigint {
  const t = thresholdFloat(rate);
  // At a rate of 1 or more the product is 2^64, which Rust's cast saturates.
  return t >= 2 ** 64 ? 0xffff_ffff_ffff_ffffn : BigInt(t);
}

// ---------------------------------------------------------------------------
// Hashing: the bytes the Rust port feeds its hasher, tagged and
// length-prefixed, so that no two structures hash alike. They go straight
// into the pipeline's hasher, piece by piece.

function kindCode(kind: ReportKind): number {
  switch (kind) {
    case "error":
      return 0;
    case "metric":
      return 1;
    case "event":
      return 2;
    case "healthcheck":
      return 3;
  }
}

const encoder = new TextEncoder();
let scratch = new Uint8Array(256);

// The string's UTF-8 bytes, `length` of them.
function addString(h: Blake3, s: string, length: number): void {
  if (length === s.length) {
    h.addAscii(s);
    return;
  }
  if (scratch.length < length) scratch = new Uint8Array(Math.max(length, 2 * scratch.length));
  const { written } = encoder.encodeInto(s, scratch);
  h.addBytes(scratch, 0, written);
}

function addTagged(h: Blake3, tag: string, s: string): void {
  h.addAscii(tag);
  const length = utf8Length(s);
  h.addInt64(length);
  addString(h, s, length);
}

function hashValue(h: Blake3, value: Value): void {
  switch (value.type) {
    case "null":
      h.addAscii("|n|");
      return;
    case "bool":
      h.addAscii("|b|");
      h.addByte(value.value ? 1 : 0);
      return;
    case "uint":
    case "int":
      h.addAscii(value.type === "uint" ? "|u|" : "|i|");
      if (typeof value.value === "bigint") h.addBigInt64(value.value);
      else h.addInt64(value.value);
      return;
    case "float":
      h.addAscii("|f|");
      h.addFloat64(value.value);
      return;
    case "string":
      addTagged(h, "|s|", value.value);
      return;
    case "rawJson":
      addTagged(h, "|j|", value.value);
      return;
  }
}

function hashObject(h: Blake3, payload: Payload): void {
  h.addAscii("|object|");
  h.addInt64(payload.fields.length);
  h.addInt64(payload.sections.length);
  h.addInt64(payload.arrays.length);
  for (const f of payload.fields) {
    addTagged(h, "|k|", f.key);
    hashValue(h, f.value);
  }
  for (const s of payload.sections) {
    addTagged(h, "|section|", s.key);
    hashObject(h, s.payload);
  }
  for (const a of payload.arrays) {
    addTagged(h, "|array|", a.key);
    hashItems(h, a.items);
  }
}

function hashItems(h: Blake3, items: readonly Item[]): void {
  h.addAscii("|items|");
  h.addInt64(items.length);
  for (const item of items) {
    if (item.type === "object") {
      h.addAscii("|obj|");
      hashObject(h, item.payload);
    } else if (item.type === "array") {
      h.addAscii("|arr|");
      hashItems(h, item.items);
    } else {
      h.addAscii("|val|");
      hashValue(h, item);
    }
  }
}

// A digest as dedupe keys it: its 32 bytes as sixteen 16-bit code units,
// then the report's kind. A string, so that a Map compares it by value.
function dedupeKeyOf(words: Int32Array, kind: ReportKind): string {
  const c = (i: number, shift: number) => ((words[i] as number) >>> shift) & 0xffff;
  return String.fromCharCode(
    c(0, 0),
    c(0, 16),
    c(1, 0),
    c(1, 16),
    c(2, 0),
    c(2, 16),
    c(3, 0),
    c(3, 16),
    c(4, 0),
    c(4, 16),
    c(5, 0),
    c(5, 16),
    c(6, 0),
    c(6, 16),
    c(7, 0),
    c(7, 16),
    kindCode(kind),
  );
}

// A report's two hashes, each computed the first time a step reads it:
// dedupe (the dedupe key's hash, or the payload's), sampling at a rate
// strictly between 0 and 1, and a full reservoir (the payload's). The
// pipeline keeps two and resets one per report, so accepting a report
// allocates none.
class Hashes {
  report: Report | undefined = undefined;
  payloadReady = false;
  readonly payloadWords = new Int32Array(8);
  dedupeKey: string | undefined = undefined;

  reset(report: Report): void {
    this.report = report;
    this.payloadReady = false;
    this.dedupeKey = undefined;
  }

  // The hash sampling and reservoirs read: the report's kind, source,
  // dedupe key and payload.
  payload(h: Blake3): Int32Array {
    if (!this.payloadReady) {
      const report = this.report as Report;
      h.addAscii(report.kind);
      addTagged(h, "|source|", report.source);
      if (report.dedupeKey !== undefined) addTagged(h, "|dedupe|", report.dedupeKey);
      hashObject(h, report.payload);
      this.payloadWords.set(h.digestWords());
      this.payloadReady = true;
    }
    return this.payloadWords;
  }

  // With a dedupe key, dedupe compares it, the kind, source and event;
  // without one, the payload's hash.
  dedupe(h: Blake3): string {
    if (this.dedupeKey === undefined) {
      const report = this.report as Report;
      if (report.dedupeKey === undefined) {
        this.dedupeKey = dedupeKeyOf(this.payload(h), report.kind);
      } else {
        h.addAscii(report.kind);
        addTagged(h, "|source|", report.source);
        addTagged(h, "|event|", eventOf(report.payload) ?? "");
        addTagged(h, "|key|", report.dedupeKey);
        this.dedupeKey = dedupeKeyOf(h.digestWords(), report.kind);
      }
    }
    return this.dedupeKey;
  }
}

// ---------------------------------------------------------------------------
// Queues: rings that grow and are never shrunk, so a push allocates nothing
// once one has its size.

class Ring<T> {
  private data: (T | undefined)[] = [];
  private head = 0;
  length = 0;

  push(x: T): void {
    if (this.length === this.data.length) this.grow();
    this.data[(this.head + this.length) & (this.data.length - 1)] = x;
    this.length++;
  }

  // The oldest; the ring must not be empty.
  front(): T {
    return this.data[this.head] as T;
  }

  // The slot keeps its value until a push overwrites it: at most a ring's
  // worth of values outlive their entries.
  dropFront(): void {
    this.head = (this.head + 1) & (this.data.length - 1);
    this.length--;
  }

  private grow(): void {
    const cap = this.data.length;
    const data = new Array<T | undefined>(Math.max(16, 2 * cap));
    for (let i = 0; i < this.length; i++) data[i] = this.data[(this.head + i) & (cap - 1)];
    this.data = data;
    this.head = 0;
  }
}

// ---------------------------------------------------------------------------
// Metric aggregation

// One aggregated field over a window; kept, emptied, from one window to the
// next.
class FieldAggregate {
  readonly name: string;
  count = 0;
  sum = 0;
  min = 0;
  max = 0;
  samples: number[] = [];
  nSamples = 0;

  constructor(name: string) {
    this.name = name;
  }
}

// One `groupBy` field's counts over a window: present once a report has the
// field, even if its value is not counted.
class Group {
  readonly name: string;
  present = false;
  readonly values = new Map<string, number>();

  constructor(name: string) {
    this.name = name;
  }
}

// The nearest-rank `percent`th percentile of the sorted samples: the
// ceil(percent/100 * n)-th smallest, counting from 1, clamped to [1, n].
function percentile(sorted: readonly number[], percent: number): number | undefined {
  const n = sorted.length;
  if (n === 0) return undefined;
  const rank = Math.max(1, Math.min(n, Math.floor((percent * n + 99) / 100)));
  return sorted[rank - 1];
}

// The order samples are sorted in, the same in every port: by value, a NaN
// after every number and NaNs tied, -0 and 0 tied. The sort is stable.
const compareSamples = (a: number, b: number): number => {
  if (a < b) return -1;
  if (a > b) return 1;
  const nanA = Number.isNaN(a);
  return nanA === Number.isNaN(b) ? 0 : nanA ? 1 : -1;
};

// The window of one policy's source and event. Its fields and groups are
// made with it, one per distinct name, in name order; `fieldSlots` and
// `groupSlots` follow the configuration's lists, a repeated name sharing
// its aggregate.
class Window {
  readonly source: string;
  readonly event: string;
  readonly agg: MetricAggregateConfig;
  startMs: number | undefined = undefined;
  readonly fields: readonly FieldAggregate[];
  readonly fieldSlots: readonly FieldAggregate[];
  readonly groups: readonly Group[];
  readonly groupSlots: readonly Group[];

  constructor(source: string, event: string, agg: MetricAggregateConfig) {
    this.source = source;
    this.event = event;
    this.agg = agg;
    const fields = new Map<string, FieldAggregate>();
    for (const name of [...new Set(agg.fields)].sort(compareUtf8)) {
      fields.set(name, new FieldAggregate(name));
    }
    const groups = new Map<string, Group>();
    for (const name of [...new Set(agg.groupBy)].sort(compareUtf8)) {
      groups.set(name, new Group(name));
    }
    this.fields = [...fields.values()];
    this.groups = [...groups.values()];
    this.fieldSlots = agg.fields.map((name) => fields.get(name) as FieldAggregate);
    this.groupSlots = agg.groupBy.map((name) => groups.get(name) as Group);
  }

  hasData(): boolean {
    return this.fields.some((a) => a.count > 0) || this.groups.some((g) => g.present);
  }

  reset(nowMs: number): void {
    this.startMs = nowMs;
    for (const a of this.fields) {
      a.count = 0;
      a.sum = 0;
      a.min = 0;
      a.max = 0;
      a.nSamples = 0;
    }
    for (const g of this.groups) {
      g.present = false;
      g.values.clear();
    }
  }

  report(startMs: number): Report {
    const windowMs = this.agg.windowMs;
    const fields = this.fields.filter((a) => a.count > 0);
    const groups = this.groups.filter((g) => g.present);
    const payload = PayloadBuilder.create("metric_aggregate")
      .uint("window_ms", windowMs)
      .uint("window_start_ms", startMs)
      .section("metric", (m) => m.string("source", this.source).string("event", this.event))
      .section("fields", (o) => {
        for (const a of fields) o.section(a.name, (f) => fieldObject(f, a));
      })
      .section("groups", (o) => {
        for (const g of groups) {
          const values = [...g.values].sort(([a], [b]) => compareUtf8(a, b));
          o.section(g.name, (s) => {
            for (const [value, count] of values) s.uint(value, count);
          });
        }
      })
      .finish();
    return makeReport("metric", PIPELINE_SOURCE, payload);
  }
}

function fieldObject(o: PayloadBuilder, a: FieldAggregate): void {
  const samples = a.samples.slice(0, a.nSamples);
  const sorted = samples.slice().sort(compareSamples);
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  o.uint("count", a.count)
    .float("min", a.min)
    .float("max", a.max)
    .field("avg", floatOrNull(a.count === 0 ? undefined : a.sum / a.count))
    .field("p50", floatOrNull(p50))
    .field("p95", floatOrNull(p95))
    .arrayValues("samples", samples.map(Value.float));
}

const floatOrNull = (x: number | undefined): Value =>
  x === undefined ? Value.null : Value.float(x);

// A value as text, as aggregation groups count it: `unknown` without one.
const groupText = (value: Value): string => valueToText(value) ?? "unknown";

// ---------------------------------------------------------------------------
// The pipeline

// A metric policy, indexed: its clamped rate and its window, if it
// aggregates.
interface Resolved {
  readonly sampleRate: number | undefined;
  readonly window: Window | undefined;
}

// A key's last sighting and the generation of its newest entry in the
// dedupe queue, so that a queue entry evicts its key only while it is that
// newest one.
interface Sighting {
  seenMs: number;
  newest: number;
}

const NOTHING: AcceptOutcome = Object.freeze({ record: undefined, aggregate: undefined });

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

// `n` in base 62, as the other ports write run IDs.
function base62(n: bigint): string {
  if (n === 0n) return "0";
  let s = "";
  for (let v = n; v > 0n; v /= 62n) s = BASE62[Number(v % 62n)] + s;
  return s;
}

// The time in nanoseconds since the Unix epoch. The clock gives
// microseconds at best, so the last three digits are zeros; nanoseconds
// keep the IDs the same size as the other ports'.
function nowNanos(): bigint {
  const ms = performance.timeOrigin + performance.now();
  return BigInt(Math.round(ms * 1000)) * 1000n;
}

/**
 * The pipeline that turns reports into records: dedupe, rate limits,
 * sampling and metric aggregation, in that order, at times the caller
 * passes in milliseconds. It runs on one thread and does no I/O, so it runs
 * in a browser as well as in Node.
 */
export class Pipeline {
  /** The pipeline's counts. */
  readonly stats = new AcceptStats();
  /**
   * Tells this pipeline's records from another run's: the nanoseconds
   * since the Unix epoch when it was made, in base 62. Only the first
   * record carries it.
   */
  readonly runId: string;
  private currentConfig: Config;
  private readonly rateLimits = new Map<string, Ring<number>>();
  private readonly seen = new Map<string, Sighting>();
  private readonly orderMs = new Ring<number>();
  private readonly orderGeneration = new Ring<number>();
  private readonly orderKey = new Ring<string>();
  private dedupeGeneration = 0;
  // One per aggregating policy, in source and event order.
  private readonly windows: readonly Window[];
  // By source, then event.
  private readonly policies = new Map<string, Map<string, Resolved>>();
  private readonly hasher = new Blake3();
  // One for the report being accepted, one for an aggregate it closes.
  private readonly reportHashes = new Hashes();
  private readonly ownHashes = new Hashes();
  private nextId = 1;

  /**
   * A pipeline with nothing seen yet, and a run ID from the clock. Metric
   * policies are indexed here: a later change to `metrics` has no effect.
   */
  constructor(config: Config = defaultConfig) {
    this.currentConfig = config;
    this.runId = base62(nowNanos());
    const last = new Map<string, Map<string, MetricPolicy>>();
    for (const p of config.metrics) {
      let byEvent = last.get(p.source);
      if (byEvent === undefined) {
        byEvent = new Map();
        last.set(p.source, byEvent);
      }
      byEvent.set(p.event, p);
    }
    const ordered = [...last]
      .flatMap(([, byEvent]) => [...byEvent.values()])
      .sort((a, b) => compareUtf8(a.source, b.source) || compareUtf8(a.event, b.event));
    const windows: Window[] = [];
    for (const p of ordered) {
      const window = p.aggregate && new Window(p.source, p.event, p.aggregate);
      if (window) windows.push(window);
      let byEvent = this.policies.get(p.source);
      if (byEvent === undefined) {
        byEvent = new Map();
        this.policies.set(p.source, byEvent);
      }
      byEvent.set(p.event, {
        sampleRate: p.sampleRate === undefined ? undefined : clamp01(p.sampleRate),
        window,
      });
    }
    this.windows = windows;
  }

  /** The configuration. */
  get config(): Config {
    return this.currentConfig;
  }

  /** Read on every report from then on, except its metric policies. */
  setConfig(config: Config): void {
    this.currentConfig = config;
  }

  /** Whether the pipeline takes reports. */
  isEnabled(): boolean {
    return this.currentConfig.enabled;
  }

  /**
   * Feeds the report to its metric policy's aggregation, then runs it
   * through dedupe, the rate limit and sampling at `nowMs`, counting the
   * outcome. The aggregate of a window the report closed skips sampling.
   * The report's hashes are computed only when a step reads them: dedupe
   * (the dedupe key's hash, or the payload's), sampling at a rate strictly
   * between 0 and 1, and a full reservoir (the payload's).
   */
  acceptReport(nowMs: number, report: Report): AcceptOutcome {
    if (!this.currentConfig.enabled) {
      this.stats.droppedDisabled++;
      return NOTHING;
    }
    const policy = this.policyOf(report);
    const hashes = this.reportHashes;
    hashes.reset(report);
    const closed = this.aggregateMetric(nowMs, report, policy, hashes);
    const aggregate = closed && this.acceptInternal(nowMs, closed);
    const record = this.acceptHashed(nowMs, report, policy, hashes, false);
    return record === undefined && aggregate === undefined ? NOTHING : { record, aggregate };
  }

  /**
   * Accepts a report the pipeline made itself, such as a flushed aggregate,
   * without sampling or aggregating it.
   */
  acceptAggregateReport(nowMs: number, report: Report): ReportRecord | undefined {
    return this.acceptInternal(nowMs, report);
  }

  /**
   * A `metric_aggregate` report for each window that has lasted its
   * `windowMs` by `nowMs` and holds data, in source and event order; each
   * such window starts again at `nowMs`. None while disabled. The reports
   * are not records yet: pass them to `acceptAggregateReport`.
   */
  flushAggregates(nowMs: number): Report[] {
    const out: Report[] = [];
    if (!this.currentConfig.enabled) return out;
    for (const w of this.windows) {
      const start = w.startMs;
      if (start !== undefined && saturatingSub(nowMs, start) >= w.agg.windowMs) {
        if (w.hasData()) out.push(w.report(start));
        w.reset(nowMs);
      }
    }
    return out;
  }

  // The metric policy of a metric or event report, looked up once per
  // report: sampling and aggregation both read it.
  private policyOf(report: Report): Resolved | undefined {
    if (report.kind === "error" || report.kind === "healthcheck") return undefined;
    const event = eventOf(report.payload);
    if (event === undefined) return undefined;
    return this.policies.get(report.source)?.get(event);
  }

  private acceptInternal(nowMs: number, report: Report): ReportRecord | undefined {
    const hashes = this.ownHashes;
    hashes.reset(report);
    return this.acceptHashed(nowMs, report, undefined, hashes, true);
  }

  private acceptHashed(
    nowMs: number,
    report: Report,
    policy: Resolved | undefined,
    hashes: Hashes,
    skipSampling: boolean,
  ): ReportRecord | undefined {
    const s = this.stats;
    if (
      dedupeApplies(this.currentConfig.dedupe, report.kind) &&
      !this.checkDedupe(nowMs, hashes.dedupe(this.hasher))
    ) {
      s.droppedDeduped++;
      return undefined;
    }
    if (!this.checkRateLimit(nowMs, report)) {
      s.droppedRateLimited++;
      return undefined;
    }
    if (!skipSampling && !this.checkSampling(report, policy, hashes)) {
      s.droppedSampled++;
      return undefined;
    }
    s.accepted++;
    const id = this.nextId++;
    return { id, timestampMs: nowMs, report, runId: id === 1 ? this.runId : undefined };
  }

  private evictFront(): void {
    if (this.orderKey.length === 0) return;
    const generation = this.orderGeneration.front();
    const key = this.orderKey.front();
    this.orderMs.dropFront();
    this.orderGeneration.dropFront();
    this.orderKey.dropFront();
    if (this.seen.get(key)?.newest === generation) this.seen.delete(key);
  }

  // Records the sighting; true unless it repeats one within the window.
  private checkDedupe(nowMs: number, key: string): boolean {
    const { windowMs, maxEntries } = this.currentConfig.dedupe;
    while (this.orderMs.length > 0 && saturatingSub(nowMs, this.orderMs.front()) > windowMs) {
      this.evictFront();
    }
    const generation = this.dedupeGeneration++;
    let duplicate = false;
    const s = this.seen.get(key);
    if (s === undefined) {
      this.seen.set(key, { seenMs: nowMs, newest: generation });
    } else {
      duplicate = saturatingSub(nowMs, s.seenMs) <= windowMs;
      s.seenMs = nowMs;
      s.newest = generation;
    }
    this.orderMs.push(nowMs);
    this.orderGeneration.push(generation);
    this.orderKey.push(key);
    while (this.orderKey.length > maxEntries) this.evictFront();
    return !duplicate;
  }

  private checkRateLimit(nowMs: number, report: Report): boolean {
    const { windowMs, maxPerWindow } = this.currentConfig.rateLimit;
    let seen = this.rateLimits.get(report.source);
    if (seen === undefined) {
      seen = new Ring<number>();
      this.rateLimits.set(report.source, seen);
    }
    while (seen.length > 0 && saturatingSub(nowMs, seen.front()) > windowMs) seen.dropFront();
    if (seen.length >= maxPerWindow) return false;
    seen.push(nowMs);
    return true;
  }

  // Whether sampling keeps the report: the payload hash is read only at a
  // rate strictly between 0 and 1. The hash's first eight bytes, as an
  // unsigned little-endian integer, are compared with the bound half by
  // half.
  private checkSampling(report: Report, policy: Resolved | undefined, hashes: Hashes): boolean {
    const rate = Math.fround(
      policy?.sampleRate ?? clamp01(samplingRateFor(this.currentConfig.sampling, report.kind)),
    );
    if (rate >= 1) return true;
    if (rate <= 0) return false;
    const words = hashes.payload(this.hasher);
    const t = thresholdFloat(rate);
    const tHi = Math.floor(t / TWO_32);
    const tLo = t - tHi * TWO_32;
    const hi = (words[1] as number) >>> 0;
    return hi < tHi || (hi === tHi && (words[0] as number) >>> 0 <= tLo);
  }

  // Feeds the report to its policy's window, and returns the window's
  // aggregate if the report closed it.
  private aggregateMetric(
    nowMs: number,
    report: Report,
    policy: Resolved | undefined,
    hashes: Hashes,
  ): Report | undefined {
    const w = policy?.window;
    if (w === undefined) return undefined;
    const agg = w.agg;
    const payload = report.payload;
    if (!hasNumber(payload, agg.fields) && !hasAny(payload, agg.groupBy)) return undefined;
    let out: Report | undefined;
    if (w.startMs !== undefined && saturatingSub(nowMs, w.startMs) >= agg.windowMs) {
      if (w.hasData()) out = w.report(w.startMs);
      w.reset(nowMs);
    } else {
      w.startMs ??= nowMs;
    }
    for (let i = 0; i < agg.fields.length; i++) {
      const v = findField(payload, agg.fields[i] as string);
      const x = v === undefined ? undefined : valueToNumber(v);
      if (x !== undefined) this.addValue(w.fieldSlots[i] as FieldAggregate, x, hashes, agg.samples);
    }
    for (let i = 0; i < agg.groupBy.length; i++) {
      const v = findField(payload, agg.groupBy[i] as string);
      if (v !== undefined) recordGroup(w.groupSlots[i] as Group, groupText(v), agg.maxGroups);
    }
    return out;
  }

  private addValue(a: FieldAggregate, value: number, hashes: Hashes, cap: number): void {
    a.count++;
    a.sum += value;
    if (a.count === 1) {
      a.min = value;
      a.max = value;
    } else {
      if (value < a.min) a.min = value;
      if (value > a.max) a.max = value;
    }
    if (cap <= 0) return;
    if (a.nSamples < cap) {
      a.samples[a.nSamples++] = value;
    } else {
      const i = this.reservoirIndex(hashes, a.count, cap);
      if (i >= 0 && i < a.nSamples) a.samples[i] = value;
    }
  }

  // Which reservoir slot the `count`th value replaces, if any: decided by
  // the report's hash and `count`.
  private reservoirIndex(hashes: Hashes, count: number, cap: number): number {
    if (count === 0 || cap === 0) return -1;
    const words = hashes.payload(this.hasher);
    const h = this.hasher;
    for (let i = 0; i < 8; i++) h.addWord(words[i] as number);
    h.addInt64(count);
    const out = h.digestWords();
    const lo = (out[0] as number) >>> 0;
    const hi = (out[1] as number) >>> 0;
    let idx: number;
    if (count <= 2 ** 21) {
      // The unsigned 64-bit value modulo `count`, from its two halves: every
      // intermediate stays below 2^53, so it is exact.
      idx = ((hi % count) * TWO_32 + lo) % count;
    } else {
      idx = Number(((BigInt(hi) << 32n) | BigInt(lo)) % BigInt(count));
    }
    return idx < cap ? idx : -1;
  }
}

function hasNumber(payload: Payload, fields: readonly string[]): boolean {
  for (const f of fields) {
    const v = findField(payload, f);
    if (v !== undefined) {
      const t = v.type;
      if (t === "bool" || t === "uint" || t === "int" || t === "float") return true;
    }
  }
  return false;
}

function hasAny(payload: Payload, fields: readonly string[]): boolean {
  for (const f of fields) if (findField(payload, f) !== undefined) return true;
  return false;
}

function recordGroup(g: Group, value: string, maxGroups: number): void {
  g.present = true;
  const n = g.values.get(value);
  if (n !== undefined) g.values.set(value, n + 1);
  else if (g.values.size < maxGroups) g.values.set(value, 1);
}

// The causet reporting pipeline: error, metric, event and healthcheck
// reports; dedupe, rate limits, sampling and metric aggregation; JSON-lines
// dumps; context trails. It knows nothing of the state machine: the
// application wires it in as a Service, and delivers records itself. The
// Node file system for the dump is in `causet-reporting/node`.

export {
  type Config,
  type ConfigResult,
  configFromJson,
  type DedupeConfig,
  type DumpConfig,
  dedupeApplies,
  defaultAggregate,
  defaultConfig,
  ENVELOPE_VERSION,
  type MetricAggregateConfig,
  type MetricPolicy,
  parseConfig,
  type RateLimitConfig,
  type SamplingConfig,
  samplingRateFor,
} from "./config.ts";
export { ContextTrail } from "./context-trail.ts";
export { FileDump, type FileSystem, MemoryFileSystem } from "./dump.ts";
export {
  ArrayBuilder,
  type ArrayField,
  eventOf,
  type Field,
  findArray,
  findField,
  findSection,
  floatToString,
  type Item,
  jsonString,
  type Payload,
  PayloadBuilder,
  payloadToJson,
  type Section,
  Value,
  valueToNumber,
  valueToText,
} from "./payload.ts";
export { Pipeline, samplingThreshold } from "./pipeline.ts";
export {
  type AcceptOutcome,
  AcceptStats,
  makeReport,
  PIPELINE_SOURCE,
  type Report,
  type ReportKind,
  type ReportRecord,
  recordToJson,
  reportToJson,
} from "./report.ts";

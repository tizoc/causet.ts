// What the application hands the pipeline, and the records it makes.

import { jsonString, type Payload, payloadToJson } from "./payload.ts";

/** What a report is; sampling rates and dedupe are set per kind. */
export type ReportKind = "error" | "metric" | "event" | "healthcheck";

/** The pipeline's own source: flushed metric aggregates come from it. */
export const PIPELINE_SOURCE = "pipeline";

/** What the application hands the pipeline. */
export interface Report {
  /** Selects the sampling rate and whether dedupe applies. */
  readonly kind: ReportKind;
  /** Where it comes from: rate limits and metric policies key on it. */
  readonly source: string;
  /** The report's content; its `event` field selects a metric policy. */
  readonly payload: Payload;
  /**
   * When set, dedupe compares it, with the kind, source and event, instead
   * of the whole payload. Not written to JSON.
   */
  readonly dedupeKey: string | undefined;
}

/** A report of `kind` from `source`, with an optional dedupe key. */
export function makeReport(
  kind: ReportKind,
  source: string,
  payload: Payload,
  dedupeKey?: string,
): Report {
  return { kind, source, payload, dedupeKey };
}

/** A report the pipeline accepted, numbered and timestamped. */
export interface ReportRecord {
  /** Position in the order the pipeline accepted reports, from 1. */
  readonly id: number;
  /** The time, in milliseconds, it was accepted at. */
  readonly timestampMs: number;
  /** The accepted report, unchanged. */
  readonly report: Report;
  /** The pipeline's run ID, on its first record only. */
  readonly runId: string | undefined;
}

function kindSourceJson(report: Report): string {
  return `"kind":"${report.kind}","source":${jsonString(report.source)},"payload":`;
}

/** One JSON object of `kind`, `source` and `payload`. */
export function reportToJson(report: Report): string {
  return `{${kindSourceJson(report)}${payloadToJson(report.payload)}}`;
}

/**
 * The dump's line, without its newline: one JSON object of `id`,
 * `timestamp_ms`, `kind`, `source` and `payload`, with `run_id` first in
 * the payload when set.
 */
export function recordToJson(record: ReportRecord): string {
  return `{"id":${record.id},"timestamp_ms":${record.timestampMs},${kindSourceJson(record.report)}${payloadToJson(record.report.payload, record.runId)}}`;
}

/** The pipeline's counts, one per outcome. */
export class AcceptStats {
  /** Reports made into records, aggregates included. */
  accepted = 0;
  /** Reports dropped while the pipeline was disabled. */
  droppedDisabled = 0;
  /** Reports over their source's rate limit. */
  droppedRateLimited = 0;
  /** Reports seen again within the dedupe window. */
  droppedDeduped = 0;
  /** Reports sampling left out. */
  droppedSampled = 0;
  /**
   * Kept for the Rust port's shape, where it counts payloads it could not
   * encode; that cannot happen here, so it stays 0.
   */
  droppedInvalid = 0;

  /** Every report counted, kept or dropped. */
  total(): number {
    return (
      this.accepted +
      this.droppedDisabled +
      this.droppedRateLimited +
      this.droppedDeduped +
      this.droppedSampled +
      this.droppedInvalid
    );
  }
}

/**
 * What accepting one report makes: the record, if it was kept, and the
 * aggregate of a window it closed, if that was kept.
 */
export interface AcceptOutcome {
  readonly record: ReportRecord | undefined;
  readonly aggregate: ReportRecord | undefined;
}

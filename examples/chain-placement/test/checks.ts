// The three checks every generated log must pass (the Rust port's
// tests/generated.rs, its checks): restart equivalence at the log's restart
// points, incremental equals from scratch, and the output's contract.

import {
  checkIncremental,
  checkRestarts,
  differenceMessage,
  mismatchMessage,
  Projector,
} from "causet/projection";
import type { Rng } from "causet/test";
import {
  ChainPlacement,
  type ChainPlacementResult,
  CLOCK_SKEW_TOLERANCE_MS,
  CONTEXT_RETENTION_MS,
  finalizedKey,
  type Output,
  outputKey,
  PROGRESS_SETTLE_BLOCKS,
  type Record,
  sameOutput,
  showOutput,
  timeMs,
} from "../src/index.ts";
import { generate, REPORTS_REACH_MS } from "./chain.ts";

export function fresh(): Projector<Record, Output> {
  const projector = new Projector<Record, Output>(timeMs);
  projector.add(new ChainPlacement());
  return projector;
}

/** Check 1: restart equivalence at the log's restart points. */
export function restartEquivalence(log: readonly Record[], restarts: readonly number[]): void {
  const checked = checkRestarts(fresh, log, restarts, { equal: sameOutput });
  if (!checked.ok) throw new Error(differenceMessage(checked.error, showOutput));
}

/**
 * Check 2: what the projection stores for each kept block is what every
 * record so far gives: the same projection keeping everything, asked for the
 * block's status from scratch.
 */
export function incrementalEqualsScratch(log: readonly Record[]): void {
  const checked = checkIncremental({
    projection: new ChainPlacement(),
    reference: ChainPlacement.unbounded(),
    records: log,
    key: outputKey,
    recompute: (kept, everything, key) =>
      kept.statusNow(key) === undefined ? undefined : everything.statusNow(key),
    equal: sameOutput,
  });
  if (!checked.ok) throw new Error(mismatchMessage(checked.error, showOutput));
}

/** Check 3: the output's contract, on the uninterrupted pass. */
export function contract(log: readonly Record[]): void {
  const projector = fresh();
  const finalized = new Map<string, ChainPlacementResult>();
  for (const record of log) {
    for (const output of projector.process(record)) {
      if (output.kind !== "finalized") continue;
      if (finalized.has(output.key)) throw new Error(`${output.key} finalized twice`);
      finalized.set(output.key, output.finalized.chainPlacement);
    }
  }
  const settled = settledWhileRetained(log, REPORTS_REACH_MS);
  for (const key of settled) {
    if (!finalized.has(key)) {
      throw new Error(`${key} was settled while retained, and never finalized`);
    }
  }
  // And only those (without this, a projection finalizing every block
  // passed).
  const settledKeys = new Set(settled);
  for (const [key, placement] of finalized) {
    if (!(placement.placementFinalized && settledKeys.has(key))) {
      throw new Error(`${key} was finalized, and never settled while retained`);
    }
  }
}

/**
 * The finalized keys of the blocks the chain progressed past while they were
 * retained: a report two heights above, timed at or after the block,
 * processed while the block was still kept, or kept when the block arrived
 * (reports are kept `reach`, `REPORTS_REACH_MS`, past blocks).
 */
export function settledWhileRetained(log: readonly Record[], reach: number): string[] {
  const newest: number[] = [];
  let max = Number.NEGATIVE_INFINITY;
  for (const record of log) {
    max = Math.max(max, record.timestampMs);
    newest.push(max);
  }
  const cutoffBefore = (position: number): number =>
    position === 0
      ? Number.NEGATIVE_INFINITY
      : (newest[position - 1] as number) - CONTEXT_RETENTION_MS;
  const settled: string[] = [];
  log.forEach((record, b) => {
    if (record.event.kind !== "produced") return;
    const produced = record.event.block;
    // As the projection reads it: no later than the tolerance after its
    // record's own time.
    const producedAt = Math.min(
      produced.producedAtMs,
      record.timestampMs + CLOCK_SKEW_TOLERANCE_MS,
    );
    const settles = log.some((context, c) => {
      if (context.event.kind !== "tip_adopted") return false;
      return (
        context.event.tip.height >= produced.blockHeight + PROGRESS_SETTLE_BLOCKS &&
        context.timestampMs >= producedAt &&
        (c > b ? producedAt >= cutoffBefore(c) : context.timestampMs >= cutoffBefore(b) - reach)
      );
    });
    if (settles) settled.push(finalizedKey(record.sender, record.runId, record.eventId));
  });
  return settled;
}

export function generated(rng: Rng): void {
  const { log, restarts } = generate(rng);
  restartEquivalence(log, restarts);
  incrementalEqualsScratch(log);
  contract(log);
}

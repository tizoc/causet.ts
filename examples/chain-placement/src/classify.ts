// Where a produced block landed, from event-time facts: a pure function,
// with the windows it reads its facts in.
//
// The classifier assumes trusted reporters, out-of-order arrival, 5-second
// slots and chain reports roughly every 30 seconds. It is an
// eventually-correct observability model, not a consensus proof. Its
// classification and reason strings are its output, and stay stable.
//
// Times and heights are numbers. The Rust port's arithmetic on them
// saturates at the bounds of an i64; every time a log holds is far below
// 2^53, where a number is exact, so plain arithmetic gives the same results.

import { Debug } from "causet";
import type { ProducedBlockObservation } from "./record.ts";

/** Event-time look-behind/look-ahead window for reference and parent context. */
export const CONTEXT_WINDOW_MS = 5 * 60 * 1_000;
/** Event-time window for external adoption reports of a produced block. */
export const ADOPTION_WINDOW_MS = 5 * 60 * 1_000;
/**
 * Worst-case tolerated clock skew between senders for event-time
 * comparisons. Delayed arrival is handled by the projection, not by
 * widening these matches.
 */
export const CLOCK_SKEW_TOLERANCE_MS = 2_000;
/** How long context is kept, behind the newest event time. */
export const CONTEXT_RETENTION_MS = 15 * 60 * 1_000;
/**
 * Diagnostic age for callers that flag stale observations. Wall-clock age
 * never finalizes placement; later chain progress does.
 */
export const ADOPTION_SETTLE_MS = 2 * 60 * 1_000;
/**
 * How many blocks past a produced block the chain must progress before its
 * placement is final: a guard against short reorgs.
 */
export const PROGRESS_SETTLE_BLOCKS = 2;
/** Height lag, relative to the reference tip, considered suspicious. */
export const HEIGHT_LAG_THRESHOLD = 2;
/** The processor and output names of a finalized placement. */
export const PROCESSOR = "chain_placement";
export const FINALIZED_OUTPUT = "produced_block_chain_placement";

/** A chain tip selected from event-time context. */
export interface ChainTipObservation {
  readonly blockHash: string;
  readonly height: number;
  readonly globalSlot: number;
  readonly timestampMs: number;
}

/** The event-time facts needed to classify one produced block. */
export interface ChainPlacementFacts {
  readonly referenceTip: ChainTipObservation | undefined;
  readonly parentTip: ChainTipObservation | undefined;
  readonly settlementTip: ChainTipObservation | undefined;
  readonly adoptionTip: ChainTipObservation | undefined;
  readonly parentSeenRecently: boolean | undefined;
  readonly adoptionSenderCount: number;
  readonly producerSelfAdopted: boolean;
  readonly slotBlockCount: number;
  readonly slotExternalAdoptionRank: number;
  readonly statusUpdatedAtMs: number;
  readonly asOfTimestampMs: number;
}

/** One produced block's placement. */
export interface ChainPlacementResult {
  readonly producedAtMs: number;
  readonly blockHash: string;
  readonly parentHash: string | undefined;
  readonly blockHeight: number;
  readonly globalSlot: number;
  readonly referenceTip: ChainTipObservation | undefined;
  readonly parentTip: ChainTipObservation | undefined;
  readonly settlementTip: ChainTipObservation | undefined;
  readonly adoptionTip: ChainTipObservation | undefined;
  readonly heightDelta: number | undefined;
  readonly chainProgressBlocks: number | undefined;
  readonly parentSeenRecently: boolean | undefined;
  readonly adoptionSenderCount: number;
  readonly externalAdoptionSeen: boolean;
  readonly producerSelfAdopted: boolean;
  readonly slotBlockCount: number;
  readonly slotExternalAdoptionRank: number;
  readonly canonical: boolean;
  readonly producedBlockAdopted: boolean;
  readonly adoptionSettled: boolean;
  readonly placementFinalized: boolean;
  readonly finalizationReason: string | undefined;
  readonly classification: string;
  readonly reason: string;
  readonly updatedAtMs: number;
}

// The classification and its reason, when nothing about the slot decides.
function byContext(
  produced: ProducedBlockObservation,
  referenceTip: ChainTipObservation | undefined,
  chainProgressSettled: boolean,
  staleHeight: boolean,
  parentSeen: boolean,
): readonly [string, string] {
  if (chainProgressSettled) return ["orphaned", "chain_advanced_without_external_adoption"];
  if (referenceTip === undefined) return ["unknown", "missing_reference_tip"];
  if (produced.parentHash === undefined) return ["unknown", "missing_parent_hash"];
  if (staleHeight && !parentSeen) return ["likely_side_chain", "height_lag_and_parent_not_recent"];
  if (staleHeight) return ["stale_parent", "height_lag"];
  if (!parentSeen) return ["stale_parent", "parent_not_recent"];
  return ["likely_main_chain", "parent_seen_recently"];
}

/**
 * Classifies one produced block from its facts. Missing reference or parent
 * evidence gives `unknown` rather than invented context; a block nobody else
 * adopted becomes `orphaned` only once chain progress settles it.
 */
export function classify(
  produced: ProducedBlockObservation,
  facts: ChainPlacementFacts,
): ChainPlacementResult {
  const {
    referenceTip,
    parentTip,
    settlementTip,
    adoptionTip,
    parentSeenRecently,
    adoptionSenderCount,
    producerSelfAdopted,
    slotBlockCount,
    slotExternalAdoptionRank,
    statusUpdatedAtMs,
  } = facts;

  const heightDelta =
    referenceTip === undefined ? undefined : produced.blockHeight - referenceTip.height;
  const externalAdoptionSeen = adoptionSenderCount > 0;
  const canonical = externalAdoptionSeen && slotExternalAdoptionRank === 1;
  const producedBlockAdopted = externalAdoptionSeen;
  const chainProgressBlocks =
    settlementTip === undefined ? undefined : settlementTip.height - produced.blockHeight;
  const chainProgressSettled =
    chainProgressBlocks !== undefined && chainProgressBlocks >= PROGRESS_SETTLE_BLOCKS;
  const placementFinalized = chainProgressSettled;
  const adoptionSettled = placementFinalized;
  const finalizationReason = chainProgressSettled ? "chain_progress" : undefined;

  const maxStaleDelta = -HEIGHT_LAG_THRESHOLD;
  const staleHeight = heightDelta !== undefined && heightDelta <= maxStaleDelta;
  const parentSeen = parentSeenRecently ?? false;

  let classification: string;
  let reason: string;
  if (canonical) {
    [classification, reason] = ["canonical", "slot_best_external_adoption"];
  } else if (externalAdoptionSeen) {
    [classification, reason] = ["orphaned", "same_slot_block_has_stronger_external_adoption"];
  } else if (slotExternalAdoptionRank > 1) {
    // Another block of the same slot has external adoption already: this
    // one lost its slot, whatever the chain does next.
    [classification, reason] = ["orphaned", "same_slot_block_has_stronger_external_adoption"];
  } else {
    [classification, reason] = byContext(
      produced,
      referenceTip,
      chainProgressSettled,
      staleHeight,
      parentSeen,
    );
  }

  const updatedAtMs =
    adoptionTip !== undefined
      ? adoptionTip.timestampMs
      : settlementTip !== undefined
        ? Math.max(statusUpdatedAtMs, settlementTip.timestampMs)
        : statusUpdatedAtMs;

  return {
    producedAtMs: produced.producedAtMs,
    blockHash: produced.blockHash,
    parentHash: produced.parentHash,
    blockHeight: produced.blockHeight,
    globalSlot: produced.globalSlot,
    referenceTip,
    parentTip,
    settlementTip,
    adoptionTip,
    heightDelta,
    chainProgressBlocks,
    parentSeenRecently,
    adoptionSenderCount,
    externalAdoptionSeen,
    producerSelfAdopted,
    slotBlockCount,
    slotExternalAdoptionRank,
    canonical,
    producedBlockAdopted,
    adoptionSettled,
    placementFinalized,
    finalizationReason,
    classification,
    reason,
    updatedAtMs,
  };
}

/** The stable idempotency key of one block's finalized placement. */
export function finalizedKey(sender: string, runId: string, eventId: number): string {
  return `${PROCESSOR}:${FINALIZED_OUTPUT}:${sender}:${runId}:${eventId}`;
}

export function sameTip(a: ChainTipObservation | undefined, b: ChainTipObservation | undefined) {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.blockHash === b.blockHash &&
    a.height === b.height &&
    a.globalSlot === b.globalSlot &&
    a.timestampMs === b.timestampMs
  );
}

// Printers in the Rust port's `Debug` form.

const { int, string, bool, option, record: struct } = Debug;

export function showTip(t: ChainTipObservation): string {
  return struct("ChainTipObservation", [
    ["block_hash", string(t.blockHash)],
    ["height", int(t.height)],
    ["global_slot", int(t.globalSlot)],
    ["timestamp_ms", int(t.timestampMs)],
  ]);
}

export function showResult(r: ChainPlacementResult): string {
  return struct("ChainPlacementResult", [
    ["produced_at_ms", int(r.producedAtMs)],
    ["block_hash", string(r.blockHash)],
    ["parent_hash", option(string, r.parentHash)],
    ["block_height", int(r.blockHeight)],
    ["global_slot", int(r.globalSlot)],
    ["reference_tip", option(showTip, r.referenceTip)],
    ["parent_tip", option(showTip, r.parentTip)],
    ["settlement_tip", option(showTip, r.settlementTip)],
    ["adoption_tip", option(showTip, r.adoptionTip)],
    ["height_delta", option(int, r.heightDelta)],
    ["chain_progress_blocks", option(int, r.chainProgressBlocks)],
    ["parent_seen_recently", option(bool, r.parentSeenRecently)],
    ["adoption_sender_count", int(r.adoptionSenderCount)],
    ["external_adoption_seen", bool(r.externalAdoptionSeen)],
    ["producer_self_adopted", bool(r.producerSelfAdopted)],
    ["slot_block_count", int(r.slotBlockCount)],
    ["slot_external_adoption_rank", int(r.slotExternalAdoptionRank)],
    ["canonical", bool(r.canonical)],
    ["produced_block_adopted", bool(r.producedBlockAdopted)],
    ["adoption_settled", bool(r.adoptionSettled)],
    ["placement_finalized", bool(r.placementFinalized)],
    ["finalization_reason", option(string, r.finalizationReason)],
    ["classification", string(r.classification)],
    ["reason", string(r.reason)],
    ["updated_at_ms", int(r.updatedAtMs)],
  ]);
}

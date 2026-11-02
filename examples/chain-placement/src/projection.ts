// Chain placement as a projection: it keeps a bounded context of the chain
// reports it has seen and the blocks produced recently, and after each
// record recomputes the blocks the record may have changed ("dirty"),
// outputting a block's status when it changes and its placement once when it
// becomes final. Blocks are kept `CONTEXT_RETENTION_MS` behind the newest
// event time seen; past that, a block stays a while as a competitor for the
// blocks of its slot still kept, and chain reports stay as long as a kept
// block or a competitor reads them. Facts are compared by event time;
// records arrive in log order.
//
// Collections are `Map`s keyed by an identity's key. Where their order
// decides what is output (the dirty blocks, recomputed and output in turn),
// they are sorted by identity first, as the other ports' ordered maps
// iterate, so that the outputs are the same on all three.

import { Debug } from "causet";
import type { Projection } from "causet/projection";
import {
  ADOPTION_WINDOW_MS,
  type ChainPlacementResult,
  type ChainTipObservation,
  CLOCK_SKEW_TOLERANCE_MS,
  CONTEXT_RETENTION_MS,
  CONTEXT_WINDOW_MS,
  classify,
  finalizedKey,
  PROCESSOR,
  PROGRESS_SETTLE_BLOCKS,
  sameTip,
  showResult,
  showTip,
} from "./classify.ts";
import {
  type ChainBlockContextObservation,
  compareIdentity,
  type EventIdentity,
  identityKey,
  identity as identityOf,
  type ProducedBlockObservation,
  type Record,
  showIdentity,
  showProduced,
} from "./record.ts";

/** A produced block's status: its facts as of now. */
export interface Status {
  readonly identity: EventIdentity;
  readonly produced: ProducedBlockObservation;
  readonly referenceTip: ChainTipObservation | undefined;
  readonly parentSeenRecently: boolean | undefined;
  readonly parentSeenAtMs: number | undefined;
  readonly adoptionSenderCount: number;
  readonly producerSelfAdopted: boolean;
  readonly firstAdoptedAtMs: number | undefined;
  readonly lastAdoptedAtMs: number | undefined;
  readonly settlementTip: ChainTipObservation | undefined;
  readonly slotBlockCount: number;
  readonly slotExternalAdoptionRank: number;
  readonly updatedAtMs: number;
}

/** A produced block's placement, once final. */
export interface Finalized {
  readonly identity: EventIdentity;
  readonly producedAtMs: number;
  readonly chainPlacement: ChainPlacementResult;
}

/**
 * What the projection outputs, each keyed as the application stores it: a
 * status by its block, a finalized placement by its idempotency key.
 */
export type Output =
  | { readonly kind: "status"; readonly key: string; readonly status: Status }
  | { readonly kind: "finalized"; readonly key: string; readonly finalized: Finalized };

/** An output's key. */
export function outputKey(output: Output): string {
  return output.key;
}

export function statusKey(id: EventIdentity): string {
  return `status:${id.sender}:${id.runId}:${id.eventId}`;
}

function statusOutput(status: Status): Output {
  return { kind: "status", key: statusKey(status.identity), status };
}

function finalizedOutput(finalized: Finalized): Output {
  const id = finalized.identity;
  return { kind: "finalized", key: finalizedKey(id.sender, id.runId, id.eventId), finalized };
}

interface ContextEntry {
  /** Arrival order among the context entries, for ties. */
  readonly sequence: number;
  readonly sender: string;
  readonly runId: string;
  readonly timestampMs: number;
  readonly observation: ChainBlockContextObservation;
}

interface ProducedBlockState {
  readonly identity: EventIdentity;
  readonly produced: ProducedBlockObservation;
  lastStatus: Status | undefined;
  placementFinalized: boolean;
  finalizedOutputEmitted: boolean;
}

interface Competitor {
  readonly identity: EventIdentity;
  readonly produced: ProducedBlockObservation;
}

interface AdoptionSummary {
  readonly senderCount: number;
  readonly firstSeenAtMs: number | undefined;
  readonly lastSeenAtMs: number | undefined;
  readonly producerSelfAdopted: boolean;
}

/**
 * A production as the projection reads it: produced no later than the clock
 * skew tolerance after its report's own time. A report timed further before
 * the production it claims would be read by its production time but
 * replayed by a warm-up by its own: kept, as a block or a competitor, past
 * where a restart can find it, so an eviction would change a kept block's
 * status only where there was no restart. A producer times its report of a
 * production at the production itself (its later updates are other events),
 * so the original never sees such a report: this changes nothing it reads,
 * and keeps a projection fed one deterministic across restarts.
 */
function asRead(produced: ProducedBlockObservation, recordMs: number): ProducedBlockObservation {
  const latest = recordMs + CLOCK_SKEW_TOLERANCE_MS;
  return { ...produced, producedAtMs: Math.min(produced.producedAtMs, latest) };
}

/**
 * How much longer than kept blocks the context they read is kept: a kept
 * block's competitors were produced up to `ADOPTION_WINDOW_MS` before it,
 * and a competitor's adoptions are read from `CLOCK_SKEW_TOLERANCE_MS`
 * before it; a kept block's own reference and parent, `CONTEXT_WINDOW_MS`
 * before it.
 */
export const CONTEXT_REACH_MS = Math.max(
  CONTEXT_WINDOW_MS,
  ADOPTION_WINDOW_MS + CLOCK_SKEW_TOLERANCE_MS,
);

/** The chain-placement projection. */
export class ChainPlacement implements Projection<Record, Output> {
  readonly name = PROCESSOR;
  /** In arrival order. */
  #contexts: ContextEntry[] = [];
  /** The kept blocks, by identity key. */
  readonly #producedBlocks = new Map<string, ProducedBlockState>();
  /** Each kept block, by the key of its status output. */
  readonly #statusKeys = new Map<string, EventIdentity>();
  /**
   * Blocks no longer kept, still read as same-slot competitors by the blocks
   * that are, by identity key.
   */
  readonly #competitors = new Map<string, Competitor>();
  #nextSequence = 0;
  #maxTimestampMs: number | undefined = undefined;
  /**
   * How far behind the newest event time context is kept, by default
   * `CONTEXT_RETENTION_MS`; `undefined` keeps everything.
   */
  #retentionMs: number | undefined = CONTEXT_RETENTION_MS;

  /**
   * The same projection keeping everything it sees: the definition the
   * bounded one approximates, for tests to compare it with.
   */
  static unbounded(): ChainPlacement {
    const projection = new ChainPlacement();
    projection.#retentionMs = undefined;
    return projection;
  }

  /** How far back a warm-up must reach: as far as context is kept. */
  get retentionMs(): number | undefined {
    return this.#retentionMs === undefined ? undefined : this.#retentionMs + CONTEXT_REACH_MS;
  }

  process(record: Record): Output[] {
    const dirty = new Map<string, EventIdentity>();
    this.#observeTimestamp(record.timestampMs);
    const event = record.event;
    switch (event.kind) {
      case "produced": {
        const produced = asRead(event.block, record.timestampMs);
        const identity = identityOf(record);
        const key = identityKey(identity);
        this.#statusKeys.set(statusKey(identity), identity);
        // A block reported again starts over, as in the other ports.
        this.#producedBlocks.set(key, {
          identity,
          produced,
          lastStatus: undefined,
          placementFinalized: false,
          finalizedOutputEmitted: false,
        });
        this.#markRelatedProducedBlocks(produced, dirty);
        dirty.set(key, identity);
        break;
      }
      case "tip_adopted": {
        const entry: ContextEntry = {
          sequence: this.#nextSequence,
          sender: record.sender,
          runId: record.runId,
          timestampMs: record.timestampMs,
          observation: event.tip,
        };
        this.#markProducedBlocksAffectedByContext(entry, dirty);
        this.#markCompetitorsOfAdopted(entry.observation.blockHash, dirty);
        this.#contexts.push(entry);
        this.#nextSequence++;
        break;
      }
      case "other":
        break;
    }
    const out = this.#emitDirty(dirty);
    this.#evictRetained();
    return out;
  }

  /**
   * The status output `key` names, recomputed now from the context kept,
   * whether or not anything marked its block; `undefined` when the key names
   * no block kept (one evicted, or a finalized placement's key). What a
   * check of incremental against from-scratch asks (`checkIncremental`).
   */
  statusNow(key: string): Output | undefined {
    const identity = this.#statusKeys.get(key);
    if (identity === undefined) return undefined;
    const state = this.#producedBlocks.get(identityKey(identity));
    if (state === undefined) return undefined;
    return statusOutput(this.#status(identity, state.produced));
  }

  #observeTimestamp(timestampMs: number): void {
    this.#maxTimestampMs =
      this.#maxTimestampMs === undefined
        ? timestampMs
        : Math.max(this.#maxTimestampMs, timestampMs);
  }

  #evictRetained(): void {
    const max = this.#maxTimestampMs;
    const retention = this.#retentionMs;
    if (max === undefined || retention === undefined) return;
    const cutoff = max - retention;
    // What a kept block reads is kept as long as it is: evicted sooner, a
    // later recompute of the block would find less than it had.
    const competitorCutoff = cutoff - ADOPTION_WINDOW_MS;
    const contextCutoff = cutoff - CONTEXT_REACH_MS;
    this.#contexts = this.#contexts.filter((entry) => entry.timestampMs >= contextCutoff);
    for (const [key, state] of this.#producedBlocks) {
      if (state.produced.producedAtMs < cutoff) {
        this.#producedBlocks.delete(key);
        this.#competitors.set(key, { identity: state.identity, produced: state.produced });
      }
    }
    for (const [key, competitor] of this.#competitors) {
      if (competitor.produced.producedAtMs < competitorCutoff) this.#competitors.delete(key);
    }
    for (const [key, identity] of this.#statusKeys) {
      if (!this.#producedBlocks.has(identityKey(identity))) this.#statusKeys.delete(key);
    }
  }

  /**
   * An adoption of a block changes the rank of every block competing for
   * its slot, kept or not: the kept ones are recomputed.
   */
  #markCompetitorsOfAdopted(blockHash: string, dirty: Map<string, EventIdentity>): void {
    const adopted: ProducedBlockObservation[] = [];
    for (const state of this.#producedBlocks.values()) {
      if (state.produced.blockHash === blockHash) adopted.push(state.produced);
    }
    for (const competitor of this.#competitors.values()) {
      if (competitor.produced.blockHash === blockHash) adopted.push(competitor.produced);
    }
    for (const [key, state] of this.#producedBlocks) {
      if (adopted.some((produced) => sameSlotCandidate(produced, state.produced))) {
        dirty.set(key, state.identity);
      }
    }
  }

  #markProducedBlocksAffectedByContext(
    context: ContextEntry,
    dirty: Map<string, EventIdentity>,
  ): void {
    const fromMs = context.timestampMs - ADOPTION_WINDOW_MS;
    const toMs = context.timestampMs + CONTEXT_WINDOW_MS;
    for (const [key, state] of this.#producedBlocks) {
      const at = state.produced.producedAtMs;
      if (at >= fromMs && at <= toMs) {
        dirty.set(key, state.identity);
        continue;
      }
      const settleHeight = state.produced.blockHeight + PROGRESS_SETTLE_BLOCKS;
      const firstSettlementAtMs = state.lastStatus?.settlementTip?.timestampMs;
      const improvesSettlementTip =
        firstSettlementAtMs === undefined || context.timestampMs < firstSettlementAtMs;
      if (
        context.timestampMs >= at &&
        context.observation.height >= settleHeight &&
        (!state.placementFinalized || improvesSettlementTip)
      ) {
        dirty.set(key, state.identity);
      }
    }
  }

  #markRelatedProducedBlocks(
    produced: ProducedBlockObservation,
    dirty: Map<string, EventIdentity>,
  ): void {
    for (const [key, state] of this.#producedBlocks) {
      if (sameSlotCandidate(produced, state.produced)) dirty.set(key, state.identity);
    }
  }

  #emitDirty(dirty: Map<string, EventIdentity>): Output[] {
    const out: Output[] = [];
    const ordered = [...dirty.values()].sort(compareIdentity);
    const pending: Array<{
      state: ProducedBlockState;
      status: Status;
      chainPlacement: ChainPlacementResult;
      statusChanged: boolean;
      finalizedOutputNeeded: boolean;
    }> = [];
    for (const identity of ordered) {
      const state = this.#producedBlocks.get(identityKey(identity));
      if (state === undefined) continue;
      const status = this.#status(identity, state.produced);
      const chainPlacement = this.#chainPlacement(status);
      const statusChanged = state.lastStatus === undefined || !sameStatus(state.lastStatus, status);
      const finalizedOutputNeeded =
        chainPlacement.placementFinalized && !state.finalizedOutputEmitted;
      if (statusChanged || finalizedOutputNeeded) {
        pending.push({ state, status, chainPlacement, statusChanged, finalizedOutputNeeded });
      }
    }
    for (const { state, status, chainPlacement, statusChanged, finalizedOutputNeeded } of pending) {
      if (statusChanged) out.push(statusOutput(status));
      if (finalizedOutputNeeded) {
        out.push(
          finalizedOutput({
            identity: state.identity,
            producedAtMs: status.produced.producedAtMs,
            chainPlacement,
          }),
        );
      }
      if (statusChanged) state.lastStatus = status;
      if (chainPlacement.placementFinalized) state.placementFinalized = true;
      if (finalizedOutputNeeded) state.finalizedOutputEmitted = true;
    }
    return out;
  }

  #status(identity: EventIdentity, produced: ProducedBlockObservation): Status {
    const referenceTip = this.#referenceTip(produced);
    const parentTip = this.#parentTip(produced);
    const settlementTip = this.#settlementTip(produced);
    const adoption = this.#adoptionSummary(identity, produced);
    const parentSeenRecently =
      produced.parentHash === undefined ? undefined : parentTip !== undefined;
    const parentSeenAtMs = parentTip?.timestampMs;
    const [slotBlockCount, slotExternalAdoptionRank] = this.#sameSlotCompetition(
      produced,
      adoption,
    );
    let updatedAtMs = produced.producedAtMs;
    for (const at of [
      referenceTip?.timestampMs,
      parentSeenAtMs,
      adoption.firstSeenAtMs,
      adoption.lastSeenAtMs,
      settlementTip?.timestampMs,
    ]) {
      if (at !== undefined && at > updatedAtMs) updatedAtMs = at;
    }
    return {
      identity,
      produced,
      referenceTip,
      parentSeenRecently,
      parentSeenAtMs,
      adoptionSenderCount: adoption.senderCount,
      producerSelfAdopted: adoption.producerSelfAdopted,
      firstAdoptedAtMs: adoption.firstSeenAtMs,
      lastAdoptedAtMs: adoption.lastSeenAtMs,
      settlementTip,
      slotBlockCount,
      slotExternalAdoptionRank,
      updatedAtMs,
    };
  }

  #chainPlacement(status: Status): ChainPlacementResult {
    const produced = status.produced;
    const adoptedAt = status.firstAdoptedAtMs ?? status.lastAdoptedAtMs;
    const adoptionTip: ChainTipObservation | undefined =
      adoptedAt === undefined
        ? undefined
        : {
            blockHash: produced.blockHash,
            height: produced.blockHeight,
            globalSlot: produced.globalSlot,
            timestampMs: adoptedAt,
          };
    const parentTip: ChainTipObservation | undefined =
      status.parentSeenAtMs === undefined
        ? undefined
        : {
            blockHash: produced.parentHash ?? "",
            height: produced.blockHeight - 1,
            globalSlot: produced.globalSlot - 1,
            timestampMs: status.parentSeenAtMs,
          };
    return classify(produced, {
      referenceTip: status.referenceTip,
      parentTip,
      settlementTip: status.settlementTip,
      adoptionTip,
      parentSeenRecently: status.parentSeenRecently,
      adoptionSenderCount: status.adoptionSenderCount,
      producerSelfAdopted: status.producerSelfAdopted,
      slotBlockCount: status.slotBlockCount,
      slotExternalAdoptionRank: status.slotExternalAdoptionRank,
      statusUpdatedAtMs: status.updatedAtMs,
      asOfTimestampMs: this.#maxTimestampMs ?? status.updatedAtMs,
    });
  }

  /** The highest report in the window around the block. */
  #referenceTip(produced: ProducedBlockObservation): ChainTipObservation | undefined {
    const fromMs = produced.producedAtMs - CONTEXT_WINDOW_MS;
    const toMs = produced.producedAtMs + CLOCK_SKEW_TOLERANCE_MS;
    let best: ContextEntry | undefined;
    for (const entry of this.#contexts) {
      if (entry.timestampMs < fromMs || entry.timestampMs > toMs) continue;
      // Of equal keys, the last, as Rust's `max_by_key` keeps.
      if (
        best === undefined ||
        compareKeys(
          [entry.observation.height, entry.timestampMs, entry.sequence],
          [best.observation.height, best.timestampMs, best.sequence],
        ) >= 0
      ) {
        best = entry;
      }
    }
    return best === undefined ? undefined : chainTip(best);
  }

  /** The latest report of the block's parent in the window. */
  #parentTip(produced: ProducedBlockObservation): ChainTipObservation | undefined {
    const parentHash = produced.parentHash;
    if (parentHash === undefined) return undefined;
    const fromMs = produced.producedAtMs - CONTEXT_WINDOW_MS;
    const toMs = produced.producedAtMs + CLOCK_SKEW_TOLERANCE_MS;
    let best: ContextEntry | undefined;
    for (const entry of this.#contexts) {
      if (
        entry.observation.blockHash !== parentHash ||
        entry.timestampMs < fromMs ||
        entry.timestampMs > toMs
      ) {
        continue;
      }
      if (
        best === undefined ||
        compareKeys([entry.timestampMs, entry.sequence], [best.timestampMs, best.sequence]) >= 0
      ) {
        best = entry;
      }
    }
    return best === undefined ? undefined : chainTip(best);
  }

  /** The first report at least `PROGRESS_SETTLE_BLOCKS` above the block. */
  #settlementTip(produced: ProducedBlockObservation): ChainTipObservation | undefined {
    const settleHeight = produced.blockHeight + PROGRESS_SETTLE_BLOCKS;
    let best: ContextEntry | undefined;
    for (const entry of this.#contexts) {
      if (entry.observation.height < settleHeight || entry.timestampMs < produced.producedAtMs) {
        continue;
      }
      // Of equal keys, the first, as Rust's `min_by_key` keeps.
      if (
        best === undefined ||
        compareKeys([entry.timestampMs, entry.sequence], [best.timestampMs, best.sequence]) < 0
      ) {
        best = entry;
      }
    }
    return best === undefined ? undefined : chainTip(best);
  }

  /**
   * Who else adopted the block within the adoption window: each other sender
   * and run once. The producer's own run does not count.
   */
  #adoptionSummary(producer: EventIdentity, produced: ProducedBlockObservation): AdoptionSummary {
    const fromMs = produced.producedAtMs - CLOCK_SKEW_TOLERANCE_MS;
    const toMs = produced.producedAtMs + ADOPTION_WINDOW_MS;
    const external = new Set<string>();
    let producerSelfAdopted = false;
    let firstSeenAtMs: number | undefined;
    let lastSeenAtMs: number | undefined;
    for (const entry of this.#contexts) {
      if (
        entry.observation.blockHash !== produced.blockHash ||
        entry.timestampMs < fromMs ||
        entry.timestampMs > toMs
      ) {
        continue;
      }
      if (entry.sender === producer.sender && entry.runId === producer.runId) {
        producerSelfAdopted = true;
      } else {
        external.add(JSON.stringify([entry.sender, entry.runId]));
        firstSeenAtMs =
          firstSeenAtMs === undefined
            ? entry.timestampMs
            : Math.min(firstSeenAtMs, entry.timestampMs);
        lastSeenAtMs =
          lastSeenAtMs === undefined
            ? entry.timestampMs
            : Math.max(lastSeenAtMs, entry.timestampMs);
      }
    }
    return { senderCount: external.size, firstSeenAtMs, lastSeenAtMs, producerSelfAdopted };
  }

  /**
   * How many blocks compete for the slot, and this one's rank among those
   * with external adoption (1 is best).
   */
  #sameSlotCompetition(
    produced: ProducedBlockObservation,
    adoption: AdoptionSummary,
  ): readonly [number, number] {
    const sameSlotBlocks = new Set<string>();
    const betterSlotBlocks = new Set<string>();
    const currentRank: AdoptionRank = {
      senderCount: adoption.senderCount,
      lastSeenAtMs: adoption.lastSeenAtMs ?? 0,
      producedAtMs: produced.producedAtMs,
      blockHash: produced.blockHash,
    };
    const consider = (otherIdentity: EventIdentity, other: ProducedBlockObservation): void => {
      if (!sameSlotCandidate(produced, other)) return;
      sameSlotBlocks.add(other.blockHash);
      if (other.blockHash === produced.blockHash) return;
      const otherAdoption = this.#adoptionSummary(otherIdentity, other);
      if (otherAdoption.senderCount === 0) return;
      const otherRank: AdoptionRank = {
        senderCount: otherAdoption.senderCount,
        lastSeenAtMs: otherAdoption.lastSeenAtMs ?? 0,
        producedAtMs: other.producedAtMs,
        blockHash: other.blockHash,
      };
      if (isBetterThan(otherRank, currentRank)) betterSlotBlocks.add(other.blockHash);
    };
    for (const state of this.#producedBlocks.values()) consider(state.identity, state.produced);
    for (const competitor of this.#competitors.values()) {
      consider(competitor.identity, competitor.produced);
    }
    return [sameSlotBlocks.size, betterSlotBlocks.size + 1];
  }
}

interface AdoptionRank {
  readonly senderCount: number;
  readonly lastSeenAtMs: number;
  readonly producedAtMs: number;
  readonly blockHash: string;
}

/**
 * More external senders first, then the latest adoption, then the earliest
 * produced, then the smaller hash.
 */
function isBetterThan(a: AdoptionRank, b: AdoptionRank): boolean {
  if (a.senderCount !== b.senderCount) return a.senderCount > b.senderCount;
  if (a.lastSeenAtMs !== b.lastSeenAtMs) return a.lastSeenAtMs > b.lastSeenAtMs;
  if (a.producedAtMs !== b.producedAtMs) return a.producedAtMs < b.producedAtMs;
  return a.blockHash < b.blockHash;
}

function sameSlotCandidate(left: ProducedBlockObservation, right: ProducedBlockObservation) {
  return (
    left.globalSlot === right.globalSlot &&
    left.blockHeight === right.blockHeight &&
    (left.parentHash === undefined ||
      right.parentHash === undefined ||
      left.parentHash === right.parentHash) &&
    Math.abs(left.producedAtMs - right.producedAtMs) <= ADOPTION_WINDOW_MS
  );
}

// Tuples of numbers compared in order, as Rust compares a key tuple.
function compareKeys(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}

function chainTip(entry: ContextEntry): ChainTipObservation {
  return {
    blockHash: entry.observation.blockHash,
    height: entry.observation.height,
    globalSlot: entry.observation.globalSlot,
    timestampMs: entry.timestampMs,
  };
}

function sameProduced(a: ProducedBlockObservation, b: ProducedBlockObservation): boolean {
  return (
    a.producedAtMs === b.producedAtMs &&
    a.blockHash === b.blockHash &&
    a.parentHash === b.parentHash &&
    a.blockHeight === b.blockHeight &&
    a.globalSlot === b.globalSlot
  );
}

/** Two statuses with the same facts, field by field. */
export function sameStatus(a: Status, b: Status): boolean {
  return (
    a.identity.sender === b.identity.sender &&
    a.identity.runId === b.identity.runId &&
    a.identity.eventId === b.identity.eventId &&
    sameProduced(a.produced, b.produced) &&
    sameTip(a.referenceTip, b.referenceTip) &&
    a.parentSeenRecently === b.parentSeenRecently &&
    a.parentSeenAtMs === b.parentSeenAtMs &&
    a.adoptionSenderCount === b.adoptionSenderCount &&
    a.producerSelfAdopted === b.producerSelfAdopted &&
    a.firstAdoptedAtMs === b.firstAdoptedAtMs &&
    a.lastAdoptedAtMs === b.lastAdoptedAtMs &&
    sameTip(a.settlementTip, b.settlementTip) &&
    a.slotBlockCount === b.slotBlockCount &&
    a.slotExternalAdoptionRank === b.slotExternalAdoptionRank &&
    a.updatedAtMs === b.updatedAtMs
  );
}

// Printers in the Rust port's `Debug` form: an output prints exactly as the
// Rust port's does, so the two ports' outputs compare as text.

const { int, string, bool, option, record: struct } = Debug;

export function showStatus(s: Status): string {
  return struct("Status", [
    ["identity", showIdentity(s.identity)],
    ["produced", showProduced(s.produced)],
    ["reference_tip", option(showTip, s.referenceTip)],
    ["parent_seen_recently", option(bool, s.parentSeenRecently)],
    ["parent_seen_at_ms", option(int, s.parentSeenAtMs)],
    ["adoption_sender_count", int(s.adoptionSenderCount)],
    ["producer_self_adopted", bool(s.producerSelfAdopted)],
    ["first_adopted_at_ms", option(int, s.firstAdoptedAtMs)],
    ["last_adopted_at_ms", option(int, s.lastAdoptedAtMs)],
    ["settlement_tip", option(showTip, s.settlementTip)],
    ["slot_block_count", int(s.slotBlockCount)],
    ["slot_external_adoption_rank", int(s.slotExternalAdoptionRank)],
    ["updated_at_ms", int(s.updatedAtMs)],
  ]);
}

export function showFinalized(f: Finalized): string {
  return struct("Finalized", [
    ["identity", showIdentity(f.identity)],
    ["produced_at_ms", int(f.producedAtMs)],
    ["chain_placement", showResult(f.chainPlacement)],
  ]);
}

export function showOutput(o: Output): string {
  switch (o.kind) {
    case "status":
      return struct("Status", [
        ["key", string(o.key)],
        ["status", showStatus(o.status)],
      ]);
    case "finalized":
      return struct("Finalized", [
        ["key", string(o.key)],
        ["finalized", showFinalized(o.finalized)],
      ]);
  }
}

/** Two outputs alike: printed alike in the Rust port's form. */
export function sameOutput(a: Output, b: Output): boolean {
  return a === b || showOutput(a) === showOutput(b);
}

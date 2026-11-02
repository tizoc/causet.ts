// The original's tests of the classifier and of chain-placement projection,
// asserting what they asserted. The original fed a whole batch of records
// before outputting; a `Projection` outputs after each record, so the batch
// test counts finalized placements, which are once per block either way.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ADOPTION_SETTLE_MS,
  ADOPTION_WINDOW_MS,
  ChainPlacement,
  type ChainPlacementFacts,
  type ChainTipObservation,
  classify,
  type Event,
  finalizedKey,
  type Output,
  type ProducedBlockObservation,
  type Record,
  type Status,
} from "../src/index.ts";

// ---------------------------------------------------------------------------
// The classifier

function producedBlock(): ProducedBlockObservation {
  return {
    producedAtMs: 1_000,
    blockHash: "block-hash-41",
    parentHash: "block-hash-40",
    blockHeight: 41,
    globalSlot: 1041,
  };
}

function tip(height: number, timestampMs: number): ChainTipObservation {
  return { blockHash: `block-hash-${height}`, height, globalSlot: height + 1_000, timestampMs };
}

const facts: ChainPlacementFacts = {
  referenceTip: undefined,
  parentTip: undefined,
  settlementTip: undefined,
  adoptionTip: undefined,
  parentSeenRecently: undefined,
  adoptionSenderCount: 0,
  producerSelfAdopted: false,
  slotBlockCount: 1,
  slotExternalAdoptionRank: 0,
  statusUpdatedAtMs: 1_000,
  asOfTimestampMs: 1_100,
};

const withReference = (f: ChainPlacementFacts): ChainPlacementFacts => ({
  ...f,
  referenceTip: tip(40, 900),
});

const withReferenceHeight = (f: ChainPlacementFacts, height: number): ChainPlacementFacts => ({
  ...f,
  referenceTip: tip(height, 900),
});

const withParentSeen = (f: ChainPlacementFacts, seen: boolean): ChainPlacementFacts => ({
  ...f,
  parentSeenRecently: seen,
  parentTip: seen ? tip(40, 950) : undefined,
});

const withExternalAdoption = (
  f: ChainPlacementFacts,
  senders: number,
  rank: number,
): ChainPlacementFacts => ({
  ...f,
  adoptionSenderCount: senders,
  slotExternalAdoptionRank: rank,
  adoptionTip: tip(41, 1_050),
});

const withSettlementHeight = (f: ChainPlacementFacts, height: number): ChainPlacementFacts => ({
  ...f,
  settlementTip: tip(height, 1_100),
});

const withAsOf = (f: ChainPlacementFacts, timestampMs: number): ChainPlacementFacts => ({
  ...f,
  asOfTimestampMs: timestampMs,
});

test("classifies core chain placement cases", () => {
  const produced = producedBlock();
  const canonical = classify(
    produced,
    withExternalAdoption(withParentSeen(withReference(facts), true), 2, 1),
  );
  assert.equal(canonical.classification, "canonical");
  assert.ok(canonical.producedBlockAdopted);
  assert.ok(!canonical.placementFinalized);
  assert.equal(canonical.finalizationReason, undefined);

  const finalizedCanonical = classify(
    produced,
    withSettlementHeight(
      withExternalAdoption(withParentSeen(withReference(facts), true), 2, 1),
      44,
    ),
  );
  assert.equal(finalizedCanonical.classification, "canonical");
  assert.ok(finalizedCanonical.placementFinalized);
  assert.equal(finalizedCanonical.finalizationReason, "chain_progress");

  const orphaned = classify(produced, withExternalAdoption(withReference(facts), 1, 2));
  assert.equal(orphaned.classification, "orphaned");
  assert.equal(orphaned.reason, "same_slot_block_has_stronger_external_adoption");

  const likelyMain = classify(produced, withParentSeen(withReference(facts), true));
  assert.equal(likelyMain.classification, "likely_main_chain");
  assert.ok(!likelyMain.placementFinalized);

  const competingAdopted = classify(produced, {
    ...withParentSeen(withReference(facts), true),
    slotExternalAdoptionRank: 2,
  });
  assert.equal(competingAdopted.classification, "orphaned");
  assert.equal(competingAdopted.reason, "same_slot_block_has_stronger_external_adoption");

  const agedWithoutProgress = classify(
    produced,
    withAsOf(
      withParentSeen(withReference(facts), true),
      produced.producedAtMs + ADOPTION_SETTLE_MS + 1,
    ),
  );
  assert.equal(agedWithoutProgress.classification, "likely_main_chain");
  assert.ok(!agedWithoutProgress.placementFinalized);

  const chainProgressOrphaned = classify(
    produced,
    withSettlementHeight(withParentSeen(withReference(facts), true), 44),
  );
  assert.equal(chainProgressOrphaned.classification, "orphaned");
  assert.equal(chainProgressOrphaned.reason, "chain_advanced_without_external_adoption");
  assert.ok(chainProgressOrphaned.placementFinalized);
  assert.equal(chainProgressOrphaned.finalizationReason, "chain_progress");

  const staleParent = classify(produced, withParentSeen(withReferenceHeight(facts, 44), true));
  assert.equal(staleParent.classification, "stale_parent");

  const missingReference = classify(produced, facts);
  assert.equal(missingReference.classification, "unknown");
  assert.equal(missingReference.reason, "missing_reference_tip");
});

test("builds a stable finalized key", () => {
  assert.equal(
    finalizedKey("sender", "run", 91),
    "chain_placement:produced_block_chain_placement:sender:run:91",
  );
});

// ---------------------------------------------------------------------------
// The projection

function recordFromRun(
  sender: string,
  runId: string,
  eventId: number,
  timestampMs: number,
  event: Event,
): Record {
  return { sender, runId, eventId, timestampMs, event };
}

function recordFrom(sender: string, eventId: number, timestampMs: number, event: Event): Record {
  return recordFromRun(sender, "run", eventId, timestampMs, event);
}

function record(eventId: number, timestampMs: number, event: Event): Record {
  return recordFrom("sender", eventId, timestampMs, event);
}

function adopted(hash: string, parentHash: string, height: number): Event {
  return {
    kind: "tip_adopted",
    tip: { blockHash: hash, parentHash, height, globalSlot: height + 1_000 },
  };
}

/** A block injected at the record's time, at slot 1041. */
function produced(timestampMs: number, hash: string, parentHash: string, height: number): Event {
  return {
    kind: "produced",
    block: {
      producedAtMs: timestampMs,
      blockHash: hash,
      parentHash,
      blockHeight: height,
      globalSlot: height + 1_000,
    },
  };
}

function processAll(projection: ChainPlacement, records: readonly Record[], out: Output[]): void {
  for (const r of records) out.push(...projection.process(r));
}

const statusCount = (out: readonly Output[]): number =>
  out.filter((o) => o.kind === "status").length;

const finalizedCount = (out: readonly Output[]): number =>
  out.filter((o) => o.kind === "finalized").length;

test("materializes produced block after chain progress", () => {
  const out: Output[] = [];
  processAll(
    new ChainPlacement(),
    [
      record(1, 1_000, adopted("parent", "grandparent", 40)),
      record(2, 1_100, produced(1_100, "produced", "parent", 41)),
      record(3, 1_200, adopted("produced", "parent", 41)),
      record(4, 1_300, adopted("settled", "produced", 44)),
    ],
    out,
  );
  assert.ok(finalizedCount(out) > 0);
});

test("late chain progress finalizes produced block outside adoption window", () => {
  const p = new ChainPlacement();
  const out: Output[] = [];
  processAll(
    p,
    [
      record(1, 1_000, adopted("parent", "grandparent", 40)),
      record(2, 1_100, produced(1_100, "produced", "parent", 41)),
    ],
    out,
  );
  out.length = 0;
  const late = 1_100 + ADOPTION_WINDOW_MS + 1;
  processAll(p, [record(3, late, adopted("settled", "other-parent", 44))], out);
  assert.ok(finalizedCount(out) > 0);
});

test("ignores unrelated events", () => {
  const out: Output[] = [];
  processAll(new ChainPlacement(), [record(1, 1_000, { kind: "other" })], out);
  assert.deepEqual(out, []);
});

test("finalized produced block ignores later settlement progress", () => {
  const p = new ChainPlacement();
  const out: Output[] = [];
  processAll(
    p,
    [
      record(1, 1_000, adopted("parent", "grandparent", 40)),
      record(2, 1_100, produced(1_100, "produced", "parent", 41)),
    ],
    out,
  );
  out.length = 0;

  processAll(p, [record(3, 1_300, adopted("settled", "produced", 44))], out);
  assert.equal(statusCount(out), 1);
  assert.equal(finalizedCount(out), 1);
  out.length = 0;

  const later = 1_100 + ADOPTION_WINDOW_MS + 1;
  processAll(p, [record(4, later, adopted("later-settled", "settled", 45))], out);
  assert.equal(statusCount(out), 0);
  assert.equal(finalizedCount(out), 0);
});

test("finalized produced block refreshes late adoption in window once", () => {
  const p = new ChainPlacement();
  const out: Output[] = [];
  processAll(
    p,
    [
      recordFrom("producer", 1, 1_000, adopted("parent", "grandparent", 40)),
      recordFrom("producer", 2, 1_100, produced(1_100, "produced", "parent", 41)),
      recordFrom("observer", 3, 1_300, adopted("settled", "produced", 44)),
    ],
    out,
  );
  assert.equal(finalizedCount(out), 1);
  out.length = 0;

  processAll(p, [recordFrom("observer", 4, 1_200, adopted("produced", "parent", 41))], out);
  assert.equal(statusCount(out), 1);
  assert.equal(finalizedCount(out), 0);
});

test("same sender different run adoption counts as external instance", () => {
  const p = new ChainPlacement();
  const out: Output[] = [];
  const made = produced(1_100, "produced", "parent", 41);
  processAll(p, [recordFromRun("producer", "producer-run", 1, 1_100, made)], out);
  out.length = 0;
  const seen = adopted("produced", "parent", 41);
  processAll(p, [recordFromRun("producer", "observer-run", 2, 1_200, seen)], out);

  const statuses: Status[] = [];
  for (const o of out) {
    if (o.kind === "status" && o.status.identity.eventId === 1) statuses.push(o.status);
  }
  const status = statuses.at(-1);
  assert.ok(status, "produced block status");
  assert.equal(status.adoptionSenderCount, 1);
  assert.ok(!status.producerSelfAdopted);
  assert.equal(status.firstAdoptedAtMs, 1_200);
});

test("every block of a batch is finalized once", () => {
  const records: Record[] = [
    recordFrom("observer", 1, 1_000, adopted("parent", "grandparent", 40)),
  ];
  for (let offset = 0; offset < 5; offset++) {
    const height = 41 + offset;
    const made = produced(1_100 + offset, `produced-${height}`, "parent", height);
    records.push(recordFrom("producer", 10 + offset, 1_100 + offset, made));
  }
  for (let offset = 0; offset < 20; offset++) {
    const height = 100 + offset;
    const seen = adopted(`settled-${height}`, "settled-parent", height);
    records.push(recordFrom("observer", 100 + offset, 1_300 + offset, seen));
  }
  const out: Output[] = [];
  processAll(new ChainPlacement(), records, out);
  assert.equal(finalizedCount(out), 5);
});

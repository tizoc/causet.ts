// Generated logs of a chain and its nodes' reports (the generator is in
// `chain.ts`), checked on every log:
// 1. restart equivalence: restarted at the generated points, warmed up in
//    log order, the projection outputs what the uninterrupted pass did;
// 2. after every record, each retained block's last status is the status
//    recomputed from every record so far;
// 3. the contract: at most one finalized placement per block, and one for
//    every block the chain progressed past while it was retained, or
//    arrived settled by a report still kept.
//
// "No slot has two blocks finalized canonical" is not part of it: a
// competitor whose production report arrives late can outrank a block
// already finalized (`findings.test.ts`).

import assert from "node:assert/strict";
import { test } from "node:test";
import { check, Rng as Seeded, Swarm } from "causet/test";
import {
  ADOPTION_WINDOW_MS,
  CLOCK_SKEW_TOLERANCE_MS,
  CONTEXT_RETENTION_MS,
  CONTEXT_WINDOW_MS,
  finalizedKey,
  identity,
  type ProducedBlockObservation,
  type Record,
  sameIdentity,
} from "../src/index.ts";
import { adopted, type Block, Chain, generate, REPORTS_REACH_MS, START, STEPS } from "./chain.ts";
import { fresh, generated, settledWhileRetained } from "./checks.ts";

test("generated logs keep restart equivalence and the contract", () => {
  check({ runs: 2_000 }, generated);
});

// The generator itself: every Edge step's recompute reaches the newer block,
// read from the log at the recompute: arrived, still kept, and within the
// windows the recompute marks (timed from the older block, one in eleven was
// not within them; and a check that only restated the timing let 151 of
// 1,431 reach a block evicted or not yet arrived). The windows hold by how
// the recompute is timed; arrived and kept are what this tests.
test("every edge recompute reaches the kept block", () => {
  let edges = 0;
  let missed = 0;
  for (let seed = 0; seed < 2_000; seed++) {
    const rng = new Seeded(seed);
    const chain = new Chain(rng);
    const swarm = new Swarm(rng, STEPS);
    while (rng.more()) chain.step(rng, swarm.pick(rng));
    const recomputes = chain.edgeRecomputes;
    chain.edgeRecomputes = [];
    const log = chain.log();
    for (const [id, newer] of recomputes) {
      edges++;
      const r = log.findIndex((record) => sameIdentity(identity(record), id));
      assert.ok(r >= 0, "the recompute is in the log");
      let newest = Number.NEGATIVE_INFINITY;
      for (let i = 0; i <= r; i++) newest = Math.max(newest, (log[i] as Record).timestampMs);
      const timed = (log[r] as Record).timestampMs;
      const reached = log.slice(0, r).some((record) => {
        if (record.event.kind !== "produced") return false;
        const produced: ProducedBlockObservation = record.event.block;
        const read = Math.min(produced.producedAtMs, record.timestampMs + CLOCK_SKEW_TOLERANCE_MS);
        return (
          produced.blockHash === newer &&
          read >= newest - CONTEXT_RETENTION_MS &&
          read >= timed - ADOPTION_WINDOW_MS &&
          read <= timed + CONTEXT_WINDOW_MS
        );
      });
      if (!reached) missed++;
    }
  }
  assert.ok(edges > 1_000, `only ${edges} Edge steps`);
  assert.equal(missed, 0, `${missed} of ${edges} Edge recomputes miss the newer block`);
});

// The generator itself: an Edge whose newer block a report arriving first,
// timed later, has already evicted is skipped (that report comes about once
// in 300,000 logs, so no run of seeds would see the skip removed).
test("an edge past an overtaking report is skipped", () => {
  for (const overtaking of [false, true]) {
    const rng = new Seeded(0);
    const chain = new Chain(rng);
    const parent = chain.tip;
    const newer: Block = { hash: "newer", height: 1, slot: 1 };
    chain.lastCompetition = {
      at: START,
      gap: 1_000,
      olderMs: START,
      newerMs: START + 1_000,
      earlyMs: undefined,
      parent,
      newer,
      newerArrival: START + 1_000,
    };
    if (overtaking) {
      const skew = (chain.nodes[0] as { skew: number }).skew;
      const past = START + 1_000 + CONTEXT_RETENTION_MS + 1 - skew;
      chain.reportArriving(0, past, START + 2_000, adopted(parent, parent));
    }
    chain.edge(rng, false);
    assert.equal(chain.edgeRecomputes.length, overtaking ? 0 : 1);
  }
});

// The generator itself: Stalled steps make blocks that only reports kept
// past the blocks' retention settle, which the contract must then require
// (without them no generated log had one, and only the hand-written test
// below tested the contract's reach).
test("stalled blocks are settled only by reports kept longer", () => {
  let reached = 0;
  for (let seed = 0; seed < 1_000; seed++) {
    const { log } = generate(new Seeded(seed));
    const within = settledWhileRetained(log, 0).length;
    const kept = settledWhileRetained(log, REPORTS_REACH_MS).length;
    if (kept > within) reached++;
  }
  // Stalled is on in half the swarms, and then about one step in five: some
  // 1,600 Stalled steps in 1,000 logs.
  assert.ok(reached >= 200, `only ${reached} of 1,000 logs need the reach`);
});

// The contract model: a block arriving past retention, settled by a report
// still kept, is finalized (a model that asked it only of reports within the
// blocks' retention missed it).
test("the contract requires a block settled by a report still kept", () => {
  const record = (sender: string, timestampMs: number, event: Record["event"]): Record => ({
    sender,
    runId: "run",
    eventId: 1,
    timestampMs,
    event,
  });
  const log = [
    record("observer", 50_000, {
      kind: "tip_adopted",
      tip: { blockHash: "h3", parentHash: "h2", height: 3, globalSlot: 3 },
    }),
    record("clock", CONTEXT_RETENTION_MS + 100_000, { kind: "other" }),
    record("producer", 0, {
      kind: "produced",
      block: { producedAtMs: 0, blockHash: "h1", parentHash: "h0", blockHeight: 1, globalSlot: 1 },
    }),
  ];
  const projector = fresh();
  const finalized = log
    .flatMap((r) => projector.process(r))
    .filter((o) => o.kind === "finalized")
    .map((o) => o.key);
  const key = finalizedKey("producer", "run", 1);
  assert.deepEqual(finalized, [key], "the projection finalizes it");
  assert.ok(settledWhileRetained(log, REPORTS_REACH_MS).includes(key));
});

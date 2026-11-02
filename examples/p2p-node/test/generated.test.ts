// The generated runs of two to four nodes (generated-runs.ts), 10,000 of
// them as in the other ports, and the floors that keep generation honest:
// refusing everything, or never reaching the states the checks are about,
// must not pass.

import assert from "node:assert/strict";
import { test } from "node:test";
import { check } from "causet/test";
import { counted, generated } from "./generated-runs.ts";

test("generated nodes keep their requests straight", () => {
  check({ runs: 10_000 }, generated);
  const c = counted;
  // Refusing everything would end every fetch once: generation must have
  // most fetches accepted, and many answered.
  assert.ok(c.refused * 2 <= c.offered, `${c.refused} of ${c.offered} fetches refused`);
  assert.ok(c.answered * 5 >= c.offered, `only ${c.answered} of ${c.offered} answered`);
  // Runs whose parents retry must retry: about three times a run.
  assert.ok(c.retries >= c.retrying, `only ${c.retries} retries over ${c.retrying} retrying runs`);
  // An overtaken dial must often reach its point, a gone with the dial still
  // out: over half of them do, and the floor is a third.
  assert.ok(
    c.kept * 3 >= c.overtaken,
    `only ${c.kept} of ${c.overtaken} overtaken dials were still out when told gone`,
  );
  // Refusals are told: stale callbacks and Intents P2P refuses must come up,
  // or the accounts check nothing. About one callback in 26 and one Intent
  // in 3.5 are refused.
  assert.ok(
    c.callbacksRefused * 50 >= c.callbacks,
    `only ${c.callbacksRefused} of ${c.callbacks} callbacks refused`,
  );
  assert.ok(
    c.intentsRefused * 8 >= c.intents,
    `only ${c.intentsRefused} of ${c.intents} Intents refused`,
  );
  assert.ok(
    c.rebound * 2 >= c.bounces,
    `only ${c.rebound} of ${c.bounces} bounces with work in flight reached a new connection`,
  );
});

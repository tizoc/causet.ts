// Generated runs of a light node and its full peers (`generated.ts`, its
// world in `sim.ts`), at the Rust port's run counts.

import { test } from "node:test";
import { check } from "causet/test";
import { generated } from "./generated.ts";

test("generated light nodes keep their invariants and answer once", () => {
  check({ runs: 5_000 }, (rng) => generated(rng, false));
});

// Services that lose answers, or send them after the node's deadline: a send
// then times out instead of waiting forever, is answered once, and a late
// answer changes nothing. (Before the deadlines, generation found the send
// waiting forever and shrank it to one send whose one answer was lost.)
test("lost and late answers end in a timeout", () => {
  check({ runs: 5_000 }, (rng) => generated(rng, true));
});

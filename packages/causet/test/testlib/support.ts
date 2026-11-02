// Shared by the test library's tests: what a failure says, as the Rust tests
// read a panic's message.

import assert from "node:assert/strict";
import type { Found } from "../../src/test/index.ts";

/** Runs `f`, which must throw; returns the message it threw with. */
export function fails(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  assert.fail("expected a failure, and it passed");
}

/** A found failure in one line, for assertion messages. */
export function foundString(f: Found): string {
  return `{ seed ${f.seed}; key ${JSON.stringify(f.key)}; choices [${f.choices.join(", ")}]; original ${f.original}; shrinks ${f.shrinks} }`;
}

/** The found failure; fails the test when there is none. */
export function found(f: Found | undefined): Found {
  if (f === undefined) assert.fail("search found no failing run");
  return f;
}

/** The first seed from 0 for which `p` holds. */
export function firstSeed(p: (seed: number) => boolean): number {
  let s = 0;
  while (!p(s)) s++;
  return s;
}

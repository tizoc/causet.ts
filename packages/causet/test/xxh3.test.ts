// Mount identities match the other ports': xxh3-64 of every length up to
// 300, covering each of the algorithm's paths, against the Rust crate's
// output (the OCaml port checks the same file).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { formatInstance } from "../src/ids.ts";
import { xxh3 } from "../src/xxh3.ts";

test("every length matches the Rust port", () => {
  const lines = readFileSync(new URL("xxh3_vectors.txt", import.meta.url), "utf8").split("\n");
  let checked = 0;
  for (const line of lines) {
    if (line === "") continue;
    const at = line.lastIndexOf(" ");
    const input = line.slice(0, at);
    assert.equal(formatInstance(xxh3(input)), line.slice(at + 1), `length ${input.length}`);
    checked++;
  }
  assert.equal(checked, 308);
});

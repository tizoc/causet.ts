import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the runnable shop checks out and reorders the same component's replies", () => {
  const stdout = execFileSync(
    process.execPath,
    [fileURLToPath(new URL("../src/main.ts", import.meta.url))],
    { encoding: "utf8" },
  );
  assert.equal(
    stdout,
    "before delivery: pending=1, paid=[]\nafter delivery: pending=0, paid=[4]\nsimulation: declined=[200], paid=[30]\n",
  );
});

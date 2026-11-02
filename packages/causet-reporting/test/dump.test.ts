// The file dump, on Node's files and in memory.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  defaultConfig,
  FileDump,
  MemoryFileSystem,
  makeReport,
  PayloadBuilder,
  type ReportRecord,
} from "../src/index.ts";
import { nodeFileDump } from "../src/node.ts";

const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), `causet-reporting-${prefix}-`));

const record = (timestampMs: number, value: number, id = 1): ReportRecord => ({
  id,
  timestampMs,
  report: makeReport("metric", "test", PayloadBuilder.empty().uint("value", value).finish()),
  runId: undefined,
});

test("the dump writes JSON lines", () => {
  const dir = tempDir("reports");
  const fs = nodeFileDump({ ...defaultConfig.dump, dir, maxFileSizeBytes: 0 });
  fs.dump(record(123, 1));
  const contents = readFileSync(join(dir, "reports.jsonl"), "utf8");
  assert.ok(contents.endsWith("\n"));
  const j = JSON.parse(contents.trim());
  assert.equal(j.source, "test");
  assert.equal(j.payload.value, 1);
  assert.equal(
    contents,
    '{"id":1,"timestamp_ms":123,"kind":"metric","source":"test","payload":{"value":1}}\n',
  );
});

test("the dump rotates on size", () => {
  const dir = tempDir("reports-rotate");
  const fs = nodeFileDump({ ...defaultConfig.dump, dir, maxFileSizeBytes: 1 });
  fs.dump(record(100, 1));
  fs.dump(record(200, 2, 2));
  fs.dump(record(200, 3, 3));
  assert.deepEqual(readdirSync(dir).sort(), [
    "reports-200-1.jsonl",
    "reports-200.jsonl",
    "reports.jsonl",
  ]);
});

test("the dump makes its directory, and writes nothing without one or while disabled", () => {
  const dir = join(tempDir("nested"), "a", "b");
  nodeFileDump({ ...defaultConfig.dump, dir }).dump(record(1, 1));
  assert.deepEqual(readdirSync(dir), ["reports.jsonl"]);
  const memory = new MemoryFileSystem();
  new FileDump({ ...defaultConfig.dump }, memory).dump(record(1, 1));
  new FileDump({ ...defaultConfig.dump, dir: "d", enabled: false }, memory).dump(record(1, 1));
  assert.equal(memory.files.size, 0);
});

// Every file-system call is synchronous: one that returns a promise would
// write later, perhaps out of order, and fail with no caller to tell.
test("a file system whose append returns a promise is refused", async () => {
  let rejected = 0;
  const onUnhandled = (): void => {
    rejected++;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const memory = new MemoryFileSystem();
    const lazy = Object.assign(Object.create(memory) as MemoryFileSystem, {
      append: async () => {
        throw new Error("disk gone");
      },
    });
    const dump = new FileDump({ ...defaultConfig.dump, dir: "d" }, lazy);
    assert.throws(() => dump.dump(record(1, 1)), /file system's append returned a promise/);
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(rejected, 0, "its rejection is observed");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

// Writers taking turns, as tasks on one thread do: each line stays whole.
test("a shared dump keeps each line whole", async () => {
  const memory = new MemoryFileSystem();
  const fs = new FileDump({ ...defaultConfig.dump, dir: "out", maxFileSizeBytes: 0 }, memory);
  const body = "x".repeat(1024);
  const writers = 8;
  const each = 4;
  await Promise.all(
    Array.from({ length: writers }, async (_, w) => {
      for (let i = 0; i < each; i++) {
        await Promise.resolve();
        fs.dump({
          id: w * each + i + 1,
          timestampMs: 100,
          report: makeReport(
            "error",
            "test",
            PayloadBuilder.create("concurrent").string("body", body).finish(),
          ),
          runId: undefined,
        });
      }
    }),
  );
  const lines = (memory.files.get("out/reports.jsonl") ?? "").trimEnd().split("\n");
  assert.equal(lines.length, writers * each);
  for (const l of lines) JSON.parse(l);
});

test("an in-memory dump rotates by UTF-8 size", () => {
  const memory = new MemoryFileSystem();
  const fs = new FileDump(
    { ...defaultConfig.dump, dir: "logs", filename: "r", maxFileSizeBytes: 90 },
    memory,
  );
  const r = (n: number) => ({
    ...record(n, n, n),
    report: makeReport("event", "é", PayloadBuilder.empty().string("s", "😀".repeat(5)).finish()),
  });
  fs.dump(r(1));
  fs.dump(r(2));
  assert.deepEqual([...memory.files.keys()].sort(), ["logs/r", "logs/r-2.jsonl"]);
  assert.deepEqual([...memory.dirs], ["logs"]);
});

// The logger and application logs at scheduler time (the Rust port's
// tests/observe.rs, its Logger half), with records collected by a
// `MemorySink` in place of a `tracing` subscriber.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type LogField, ManualClock, message, type Payload } from "../../src/index.ts";
import {
  type BugReport,
  consoleSink,
  type Execution,
  type InlineCall,
  Logger,
  type LogRecord,
  type LogSink,
  logAt,
  MemorySink,
  type Refusal,
  setLogSink,
  TARGET,
} from "../../src/observers/index.ts";
import { fixture, inline } from "../support/downloads.ts";

function field(record: LogRecord, name: string): string {
  const value = record.fields.get(name);
  return value === undefined ? "<missing>" : String(value);
}

type PeerAction = { readonly kind: "peer.dropped"; readonly peer: number; readonly addr: string };

const peerActions = message<PeerAction>("peer.action", {
  levels: { "peer.dropped": "warn" },
  fields: { "peer.dropped": ["peer", { field: "addr", display: true }] },
});

const dropped: Payload = {
  message: peerActions,
  value: { kind: "peer.dropped", peer: 3, addr: "10.0.0.1" },
};

function execution(id: number, time: number): Execution {
  return {
    category: "action",
    path: "/peers",
    instance: 1n,
    message: "peer.action",
    kind: "peer.dropped",
    meta: { id, depth: 1, time, origin: undefined },
    answers: undefined,
  };
}

describe("logger", () => {
  test("every execution is one record with its metadata", () => {
    const clock = new ManualClock(1000);
    const f = fixture(inline, 4, { clock });
    const sink = new MemorySink();
    f.store.addObserver(new Logger({ label: "node-1", sink }));

    f.store.dispatchOrThrow(f.a, { kind: "downloader.fetch", url: "alpha" });
    f.store.drainEvents(16);

    const records = sink.records;
    assert.deepEqual(
      records.map((r) => [field(r, "category"), field(r, "kind")]),
      [
        ["action", "downloader.fetch"],
        ["effect", "downloader.effect.fetch"],
        ["event", "download.done"],
        ["action", "downloader.completed"],
        ["action", "downloader.finished"],
      ],
    );
    assert.ok(records.every((r) => r.target === TARGET && r.level === "debug"));
    assert.ok(records.every((r) => field(r, "label") === "node-1" && !r.fields.has("fields")));

    // The clock stands at 1000: every execution is at 1000, numbered from 1.
    const fetch = records[0] as LogRecord;
    assert.deepEqual(
      ["time", "id", "causal", "type", "path", "depth"].map((n) => field(fetch, n)),
      ["1000", "1", "1", "downloader.action", "/a", "1"],
    );
    assert.ok(!fetch.fields.has("answers"));
    const done = records[2] as LogRecord;
    assert.equal(field(done, "answers"), field(records[1] as LogRecord, "id"));
  });

  test("an execution's fields come in a fixed order, as one line", () => {
    const sink = new MemorySink();
    new Logger({ label: "n", sink }).actionStart(execution(7, 70), dropped);
    assert.deepEqual(
      [...(sink.records[0] as LogRecord).fields.keys()],
      ["time", "label", "category", "type", "kind", "path", "id", "causal", "depth", "fields"],
    );
    assert.equal((sink.records[0] as LogRecord).message, "");
  });

  test("a message chooses its level and fields", () => {
    const sink = new MemorySink();
    new Logger({ sink }).actionStart(execution(7, 7), dropped);

    assert.equal(sink.records.length, 1);
    const record = sink.records[0] as LogRecord;
    assert.equal(record.level, "warn");
    assert.equal(field(record, "fields"), "peer=3 addr=10.0.0.1");
    assert.ok(!record.fields.has("label"));
  });

  // A refused Action and an inline one are logged at the message's level,
  // with what refused it and where it came from, or the execution it ran
  // within.
  test("refused and inline actions are logged", () => {
    const refusal: Refusal = {
      path: "/peers",
      instance: 1n,
      message: "peer.action",
      kind: "peer.dropped",
      sent: { kind: "inline", at: 7 },
      by: "guard",
      time: 7,
    };
    const call: InlineCall = {
      path: "/peers",
      instance: 1n,
      message: "peer.action",
      kind: "peer.dropped",
      within: 9,
      time: 4,
      rootGuardSkipped: true,
    };
    const sink = new MemorySink();
    const logger = new Logger({ sink });
    logger.actionRefused(refusal, dropped);
    logger.inlineAction(call, dropped);

    assert.equal(sink.records.length, 2);
    const [refused, inlined] = sink.records as [LogRecord, LogRecord];
    assert.deepEqual([refused.level, inlined.level], ["warn", "warn"]);
    assert.deepEqual(
      ["refused", "sent", "causal", "kind", "fields"].map((n) => field(refused, n)),
      ["guard", "inline", "7", "peer.dropped", "peer=3 addr=10.0.0.1"],
    );
    assert.ok(!refused.fields.has("id"), "a refused Action has no execution");
    // An inline call is stamped with its parent's time, not its ID.
    assert.deepEqual(
      ["time", "within", "path", "kind", "root_guard_skipped"].map((n) => field(inlined, n)),
      ["4", "9", "/peers", "peer.dropped", "true"],
    );
  });

  test("a Store logs an Action its Effect sent and the component refused", () => {
    const f = fixture(inline, 4, { clock: new ManualClock(5) });
    const sink = new MemorySink();
    f.store.addObserver(new Logger({ sink }));
    // The probe's Effect sends Note(0), which the downloader refuses, then Note(1).
    f.store.dispatchOrThrow(f.a, { kind: "downloader.probe" });

    const refused = sink.records.filter((r) => r.fields.has("refused"));
    assert.equal(refused.length, 1);
    const effect = sink.records.find((r) => field(r, "category") === "effect");
    assert.deepEqual(
      ["time", "kind", "refused", "sent", "causal"].map((n) => field(refused[0] as LogRecord, n)),
      ["5", "downloader.note", "component", "effect", effect && field(effect, "id")],
    );
  });

  test("an Action refused at the root has no causal execution", () => {
    const sink = new MemorySink();
    new Logger({ sink }).actionRefused(
      {
        path: "/peers",
        instance: 1n,
        message: "peer.action",
        kind: "peer.dropped",
        sent: { kind: "root" },
        by: "component",
        time: 3,
      },
      dropped,
    );
    const record = sink.records[0] as LogRecord;
    assert.deepEqual(
      ["time", "refused", "sent"].map((n) => field(record, n)),
      ["3", "component", "root"],
    );
    assert.ok(!record.fields.has("causal"));
  });

  // The call carries its parent's time, whether or not this logger saw the
  // parent start.
  test("an inline call carries its parent's time", () => {
    const sink = new MemorySink();
    const logger = new Logger({ sink });
    const call: InlineCall = {
      path: "/peers",
      instance: 1n,
      message: "peer.action",
      kind: "peer.dropped",
      within: 9,
      time: 900,
      rootGuardSkipped: false,
    };
    logger.inlineAction(call, dropped);
    logger.actionStart(execution(9, 900), dropped);
    logger.inlineAction(call, dropped);

    const [unseen, , seen] = sink.records as [LogRecord, LogRecord, LogRecord];
    assert.equal(field(unseen, "time"), "900");
    assert.equal(field(seen, "time"), "900");
    // A mount with no root guard: the flag is left out.
    assert.ok(!unseen.fields.has("root_guard_skipped"));
  });

  test("a bug report is logged as an error with its place and fields", () => {
    const report: BugReport = {
      message: "balance went negative",
      fields: [["balance", "-3"]] as readonly LogField[],
      file: "wallet.ts",
      line: 12,
      place: { phase: { kind: "reducer" }, at: 4, component: 1n, path: "/wallet", sequence: 0 },
    };
    const sink = new MemorySink();
    new Logger({ label: "node-1", sink }).bug(report);

    const record = sink.records[0] as LogRecord;
    assert.equal(record.level, "error");
    assert.equal(record.message, "bug condition: balance went negative");
    assert.deepEqual(
      [...record.fields],
      [
        ["label", "node-1"],
        ["phase", "Reducer"],
        ["id", 4],
        ["path", "/wallet"],
        ["sequence", 0],
        ["file", "wallet.ts"],
        ["line", 12],
        ["fields", "balance=-3"],
      ],
    );
  });

  test("a sink that keeps nothing at the level is given no record", () => {
    let asked = 0;
    const off: LogSink = {
      enabled: () => {
        asked += 1;
        return false;
      },
      log: () => assert.fail("no record when logging is off"),
    };
    const logger = new Logger({ sink: off });
    logger.actionStart(execution(1, 1), dropped);
    logger.inlineAction(
      {
        path: "/",
        instance: 1n,
        message: "peer.action",
        kind: "peer.dropped",
        within: 1,
        time: 1,
        rootGuardSkipped: false,
      },
      dropped,
    );
    assert.equal(asked, 2);
  });

  test("a logger without a sink writes to the current one", () => {
    const sink = new MemorySink();
    const previous = setLogSink(sink);
    try {
      new Logger().actionStart(execution(1, 1), dropped);
    } finally {
      setLogSink(previous);
    }
    assert.deepEqual(
      sink.records.map((r) => field(r, "id")),
      ["1"],
    );
  });

  test("the console sink writes one line per record at its level or above", () => {
    const lines: string[] = [];
    const console = {
      debug: (l: string) => lines.push(`debug: ${l}`),
      info: (l: string) => lines.push(`info: ${l}`),
      warn: (l: string) => lines.push(`warn: ${l}`),
      error: (l: string) => lines.push(`error: ${l}`),
    };
    const logger = new Logger({ label: "n", sink: consoleSink({ level: "warn", console }) });
    logger.actionStart(execution(7, 70), dropped);
    logger.actionStart(execution(8, 80), {
      message: message<{ readonly kind: "quiet" }>("quiet"),
      value: { kind: "quiet" },
    });
    assert.deepEqual(lines, [
      "warn: WARN causet.exec: time=70 label=n category=action type=peer.action kind=peer.dropped path=/peers id=7 causal=7 depth=1 fields=peer=3 addr=10.0.0.1",
    ]);
  });
});

describe("application logs", () => {
  test("application logs carry the scheduler time", () => {
    const sink = new MemorySink();
    const previous = setLogSink(sink);
    try {
      logAt("info", 42, "stale job", { job: 7 });
    } finally {
      setLogSink(previous);
    }

    assert.equal(sink.records.length, 1);
    const record = sink.records[0] as LogRecord;
    assert.equal(record.level, "info");
    assert.equal(record.target, TARGET);
    assert.equal(record.message, "stale job");
    assert.deepEqual(
      [...record.fields],
      [
        ["time", 42],
        ["job", 7],
      ],
    );
  });

  test("an application log below the sink's level is dropped", () => {
    const sink = new MemorySink("info");
    const previous = setLogSink(sink);
    try {
      logAt("debug", 1, "noise");
      logAt("warn", 2, "kept", {}, "shop");
    } finally {
      setLogSink(previous);
    }
    assert.deepEqual(
      sink.records.map((r) => [r.target, r.message]),
      [["shop", "kept"]],
    );
  });
});
